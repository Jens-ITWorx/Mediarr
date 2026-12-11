import { describe, expect, it } from "vitest";
import { formatDuration, formatSpeed, formatSuccessRate, needsAttention, readDownloadScorecard } from "./download-scorecard.js";

describe("FE055 download scorecard", () => {
  it("reads the server shape", () => {
    const parsed = readDownloadScorecard({
      version: 1,
      windowDays: 30,
      grabsExamined: 3,
      truncated: false,
      clients: [{ id: "c", name: "qbit", grabs: 3, imported: 2, failed: 1, successRate: 0.667, medianMinutes: 12, averageBytesPerSecond: null }],
      trackers: [],
    });
    expect(parsed.clients[0]).toMatchObject({ name: "qbit", importFailures: 0, averageBytesPerSecond: null });
    expect(() => readDownloadScorecard({ version: 1, clients: [] })).toThrow();
  });

  it("formats rates, speeds and durations honestly", () => {
    expect(formatSuccessRate(0.834)).toBe("83%");
    expect(formatSuccessRate(null)).not.toContain("%");
    expect(formatSpeed(12_400_000)).toContain("12");
    expect(formatSpeed(2_500_000)).toContain("2.5");
    expect(formatDuration(45)).toContain("45");
    expect(formatDuration(210)).toContain("3.5");
  });

  it("flags a source only with enough settled grabs", () => {
    expect(needsAttention({ imported: 1, failed: 2 })).toBe(false);
    expect(needsAttention({ imported: 6, failed: 2 })).toBe(true);
    expect(needsAttention({ imported: 9, failed: 1 })).toBe(false);
  });
});
