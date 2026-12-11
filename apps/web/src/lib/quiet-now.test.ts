import { describe, expect, it } from "vitest";
import { inQuietWindow, quietNow } from "./quiet-now.js";

// local wall-clock dates; 2026-11-10 is a Tuesday (ISO day 2)
const at = (hhmm: string, day = 10) => new Date(2026, 10, day, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)));

describe("SN092 quiet hours in the top bar", () => {
  it("follows windows across midnight and weekdays like the router", () => {
    expect(inQuietWindow("22:00-07:00", at("23:30"))).toBe(true);
    expect(inQuietWindow("22:00-07:00", at("06:59"))).toBe(true);
    expect(inQuietWindow("22:00-07:00", at("07:00"))).toBe(false);
    expect(inQuietWindow("09:00-17:00@1,3", at("10:00"))).toBe(false);
    expect(inQuietWindow("09:00-17:00@2", at("10:00"))).toBe(true);
    // after midnight the window belongs to the day it started
    expect(inQuietWindow("22:00-07:00@1", at("03:00"))).toBe(true);
    expect(inQuietWindow("garbage", at("03:00"))).toBe(false);
  });

  it("says until when, whether all rules are quiet and whether critical messages pass", () => {
    const quiet = { rules: 2, windows: [{ window: "22:00-07:00", bypassCritical: true }, { window: "23:00-08:00", bypassCritical: true }] };
    expect(quietNow(quiet, at("23:30"))).toEqual({ until: "08:00", partial: false, criticalPasses: true });
    expect(quietNow({ ...quiet, rules: 3 }, at("22:30"))).toEqual({ until: "07:00", partial: true, criticalPasses: true });
    expect(quietNow({ rules: 1, windows: [{ window: "22:00-07:00", bypassCritical: false }] }, at("23:00"))?.criticalPasses).toBe(false);
    expect(quietNow(quiet, at("12:00"))).toBeNull();
    expect(quietNow(null, at("23:00"))).toBeNull();
  });
});
