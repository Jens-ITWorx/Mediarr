import { describe, expect, it } from "vitest";
import { latestValue, sparklinePath, throughputTrend } from "./sparkline.js";

describe("VI011 sparkline", () => {
  it("draws nothing without two known points and breaks the line at gaps", () => {
    expect(sparklinePath([], 60, 16)).toBeNull();
    expect(sparklinePath([5, null], 60, 16)).toBeNull();
    const path = sparklinePath([0, 10, null, 5], 60, 16)!;
    expect(path.startsWith("M0.0 15.0 L20.0 1.0 M60.0")).toBe(true);
    expect(sparklinePath([0, 0, 0], 60, 16)).toBe("M0.0 15.0 L30.0 15.0 L60.0 15.0");
  });

  it("reports the latest value and a stall honestly", () => {
    expect(latestValue([1, 2, null])).toBe(2);
    expect(latestValue([null])).toBeNull();
    expect(throughputTrend([null, null])).toBe("unknown");
    expect(throughputTrend([0, 0])).toBe("idle");
    expect(throughputTrend([500, 400, 0, 0, 0])).toBe("stalled");
    expect(throughputTrend([0, 0, 0, 300])).toBe("moving");
  });
});
