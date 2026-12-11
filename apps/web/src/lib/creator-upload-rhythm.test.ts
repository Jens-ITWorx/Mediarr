import { describe, expect, it } from "vitest";
import { uploadRhythm } from "./creator-upload-rhythm.js";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

describe("OM122 upload rhythm", () => {
  it("buckets uploads per week with the newest week last", () => {
    const rhythm = uploadRhythm([daysAgo(1), daysAgo(2), daysAgo(8), daysAgo(90), daysAgo(200)], NOW);
    expect(rhythm.weeks).toHaveLength(13);
    expect(rhythm.weeks[12]).toBe(2);
    expect(rhythm.weeks[11]).toBe(1);
    expect(rhythm.weeks[0]).toBe(1);
    expect(rhythm.total).toBe(4);
    expect(rhythm.dated).toBe(5);
  });
  it("ignores missing, invalid and future dates", () => {
    const rhythm = uploadRhythm([null, undefined, "garbage", daysAgo(-3)], NOW);
    expect(rhythm.total).toBe(0);
    expect(rhythm.dated).toBe(1);
  });
});
