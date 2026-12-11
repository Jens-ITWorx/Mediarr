import { describe, expect, it } from "vitest";
import {
  anyTruncated,
  anyUnavailable,
  parseReleasePreview,
  releasesObserve,
  shownCount,
  topJobGroups,
} from "./observe-release.js";

const good = {
  generatedAt: "2026-11-10T10:00:00.000Z",
  heldBack: { available: true, since: "2026-11-09T10:00:00.000Z", total: 4, groups: [], truncated: false },
  jobs: {
    available: true,
    queued: 3,
    schedules: 2,
    groups: [
      { jobType: "library.scan", queued: 2, schedules: 1, nextDueAt: "2026-11-10T09:00:00.000Z" },
      { jobType: "rss.sync", queued: 0, schedules: 1, nextDueAt: null },
    ],
    truncated: false,
  },
  wanted: { available: true, dueNow: 7, activeCampaigns: 1, campaigns: [], truncated: true },
  imports: { available: true, waiting: 2, oldestCompletedAt: "2026-11-10T06:00:00.000Z", truncated: false },
};

describe("parseReleasePreview", () => {
  it("reads a well-formed answer", () => {
    const preview = parseReleasePreview(good)!;
    expect(preview.heldBack).toEqual({ available: true, since: good.heldBack.since, total: 4, truncated: false });
    expect(preview.jobs.available && preview.jobs.groups).toHaveLength(2);
    expect(preview.wanted).toEqual({ available: true, dueNow: 7, activeCampaigns: 1, truncated: true });
    expect(preview.imports.available && preview.imports.waiting).toBe(2);
    expect(anyTruncated(preview)).toBe(true);
    expect(anyUnavailable(preview)).toBe(false);
  });

  it("keeps an unavailable section unknown and never turns it into 0", () => {
    const preview = parseReleasePreview({ ...good, wanted: { available: false } })!;
    expect(preview.wanted).toEqual({ available: false });
    expect(anyUnavailable(preview)).toBe(true);
    expect(preview.jobs.available).toBe(true);
  });

  it("treats a malformed section as unknown", () => {
    for (const bad of [
      { ...good, jobs: { ...good.jobs, queued: -1 } },
      { ...good, jobs: { ...good.jobs, groups: [{ jobType: "x", queued: "2", schedules: 0, nextDueAt: null }] } },
      { ...good, imports: { available: true, waiting: 1.5, oldestCompletedAt: null, truncated: false } },
      { ...good, heldBack: { available: true, since: "yesterday", total: 1, truncated: false } },
      { ...good, wanted: { dueNow: 3, activeCampaigns: 1, truncated: false } },
      { ...good, imports: undefined },
    ]) {
      const preview = parseReleasePreview(bad)!;
      expect(anyUnavailable(preview)).toBe(true);
    }
  });

  it("rejects an answer without a timestamp", () => {
    expect(parseReleasePreview(null)).toBeNull();
    expect(parseReleasePreview([])).toBeNull();
    expect(parseReleasePreview({ ...good, generatedAt: "now" })).toBeNull();
  });
});

describe("shownCount", () => {
  it("adds a plus when the count stopped at its limit", () => {
    expect(shownCount(10000, true)).toBe("10000+");
    expect(shownCount(3, false)).toBe("3");
    expect(shownCount(1200, false, (n) => n.toLocaleString("en-US"))).toBe("1,200");
  });
});

describe("topJobGroups", () => {
  it("keeps the order and the limit", () => {
    const preview = parseReleasePreview(good)!;
    if (!preview.jobs.available) throw new Error("jobs");
    expect(topJobGroups(preview.jobs, 1).map((g) => g.jobType)).toEqual(["library.scan"]);
  });
});

describe("releasesObserve", () => {
  it("is true only for a transition that switches work on", () => {
    expect(releasesObserve("observe", "partial")).toBe(true);
    expect(releasesObserve("shadow", "full")).toBe(true);
    expect(releasesObserve("partial", "full")).toBe(true);
    expect(releasesObserve("full", "full")).toBe(false);
    expect(releasesObserve("partial", "partial")).toBe(false);
    expect(releasesObserve("full", "observe")).toBe(false);
    expect(releasesObserve("observe", "shadow")).toBe(false);
  });
});
