import { describe, expect, it } from "vitest";
import { absPositionLine, formatClock, readAbsProgress } from "./abs-progress.js";

describe("FE090 Audiobookshelf listening position", () => {
  it("reads every answer state", () => {
    expect(readAbsProgress({ state: "not-published", progress: null })).toEqual({ state: "not-published" });
    expect(readAbsProgress({ state: "not-started", connection: "ABS", progress: null })).toEqual({ state: "not-started", connection: "ABS" });
    expect(readAbsProgress({ state: "unreachable", error: "down" })).toEqual({ state: "unreachable", error: "down" });
    const found = readAbsProgress({
      state: "found",
      connection: "ABS",
      progress: { progress: 0.5, currentTimeSeconds: 3600, durationSeconds: 7200, finished: false, lastUpdate: "2026-11-09T20:00:00.000Z" },
    });
    expect(found.state).toBe("found");
    expect(() => readAbsProgress({ state: "other" })).toThrow();
  });

  it("formats a clock", () => {
    expect(formatClock(59)).toBe("0:59");
    expect(formatClock(3725)).toBe("1:02:05");
  });

  it("words the position from what is known", () => {
    const line = absPositionLine({ progress: 0.5, currentTimeSeconds: 3600, durationSeconds: 7200, finished: false, lastUpdate: null });
    expect(line).toContain("50");
    expect(line).toContain("1:00:00");
    expect(absPositionLine({ progress: 0.25, currentTimeSeconds: null, durationSeconds: null, finished: false, lastUpdate: null })).toContain("25");
    expect(absPositionLine({ progress: null, currentTimeSeconds: null, durationSeconds: null, finished: true, lastUpdate: null })).not.toContain("%");
  });
});
