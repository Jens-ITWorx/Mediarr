import { describe, expect, it } from "vitest";
import { bytesFreedWithin, daysSince, recycleCountdown, type RecycleBinEntry } from "./recycle-bin.js";

const now = Date.parse("2026-11-10T12:00:00.000Z");
const entry = (over: Partial<RecycleBinEntry>): RecycleBinEntry => ({
  id: "a",
  name: "a.mkv",
  sizeBytes: 100,
  reason: "replaced",
  deletedAt: "2026-11-01T12:00:00.000Z",
  purgeEligibleAt: "2026-11-20T12:00:00.000Z",
  needsReview: false,
  ...over,
});

describe("recycle bin countdown", () => {
  it("counts whole days up to the purge moment", () => {
    expect(recycleCountdown(entry({}), now)).toEqual({ kind: "days", days: 10 });
    expect(recycleCountdown(entry({ purgeEligibleAt: "2026-11-10T13:00:00.000Z" }), now)).toEqual({ kind: "days", days: 1 });
  });

  it("says next run, kept or review honestly", () => {
    expect(recycleCountdown(entry({ purgeEligibleAt: "2026-11-09T00:00:00.000Z" }), now)).toEqual({ kind: "nextRun" });
    expect(recycleCountdown(entry({ purgeEligibleAt: null }), now)).toEqual({ kind: "kept" });
    expect(recycleCountdown(entry({ needsReview: true }), now)).toEqual({ kind: "review" });
  });

  it("measures the oldest item and the space freed soon", () => {
    expect(daysSince("2026-11-01T12:00:00.000Z", now)).toBe(9);
    expect(daysSince(null, now)).toBe(0);
    const items = [entry({ sizeBytes: 5 }), entry({ sizeBytes: 7, purgeEligibleAt: "2026-11-11T00:00:00.000Z" }), entry({ sizeBytes: 11, purgeEligibleAt: null })];
    expect(bytesFreedWithin(items, 7, now)).toBe(7);
    expect(bytesFreedWithin(items, 30, now)).toBe(12);
  });
});
