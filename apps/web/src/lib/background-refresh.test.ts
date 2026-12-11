import { describe, expect, it } from "vitest";
import { SLOW_REFRESH_MS, isBackgroundRefresh } from "./background-refresh.js";

describe("quiet refresh without a skeleton (MA111)", () => {
  it("counts only refreshes of data already on screen", () => {
    expect(isBackgroundRefresh({ data: { items: [] }, fetchStatus: "fetching" })).toBe(true);
    expect(isBackgroundRefresh({ data: undefined, fetchStatus: "fetching" })).toBe(false);
    expect(isBackgroundRefresh({ data: { items: [] }, fetchStatus: "idle" })).toBe(false);
    expect(isBackgroundRefresh({ data: null, fetchStatus: "paused" })).toBe(false);
  });
  it("waits long enough that routine polls do not flicker", () => {
    expect(SLOW_REFRESH_MS).toBeGreaterThanOrEqual(500);
  });
});
