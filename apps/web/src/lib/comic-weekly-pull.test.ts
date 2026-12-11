import { describe, expect, it } from "vitest";
import { groupComicPullDays, parseComicWeeklyPull } from "./comic-weekly-pull.js";

const range = { start: "2026-11-02", end: "2026-11-08" };
const entry = {
  id: "issue-1",
  domain: "comic",
  date: "2026-11-04",
  title: "Series #2",
  detail: "Issue title",
  parentId: "series-1",
  status: "missing",
  releaseType: "store",
};

describe("comic weekly pull evidence", () => {
  it("requires an explicit valid response before declaring an empty week", () => {
    expect(parseComicWeeklyPull({ entries: [] }, range)).toEqual([]);
    for (const value of [null, {}, { entries: null }, { entries: [null] }, { entries: [entry, entry] }])
      expect(parseComicWeeklyPull(value, range)).toBeNull();
  });
  it("binds cover and monitoring evidence to the actual issue and parent", () => {
    const detailed = { ...entry, monitored: true, monitoring: { issue: true, series: true, effective: true },
      posterUrl: `/api/v1/artwork/poster/${entry.id}`, posterSource: "issue", requiresFileReview: true };
    expect(parseComicWeeklyPull({ entries: [detailed] }, range)?.[0]).toMatchObject({ monitoring: detailed.monitoring, posterSource: "issue", requiresFileReview: true });
    expect(parseComicWeeklyPull({ entries: [{ ...detailed, posterSource: "series", posterUrl: `/api/v1/artwork/poster/${entry.parentId}` }] }, range)?.[0]?.posterSource).toBe("series");
    for (const invalid of [
      { monitoring: { issue: true, series: true, effective: false } }, { monitored: false },
      { posterUrl: "https://untrusted.test/cover" }, { posterUrl: "/api/v1/artwork/poster/another-issue" },
      { posterSource: null }, { requiresFileReview: "true" },
    ]) expect(parseComicWeeklyPull({ entries: [{ ...detailed, ...invalid }] }, range)).toBeNull();
  });

  it.each([
    { date: "2026-11" },
    { date: "2026-02-30" },
    { date: "2026-11-04T00:00:00Z" },
    { date: "2026-11-09" },
    { date: "2026-11-01" },
    { domain: "episode" },
    { id: "" },
    { title: " " },
    { detail: {} },
    { parentId: 1 },
    { status: "unknown" },
  ])("rejects invalid, ambiguous or out-of-week records %#", (invalid) => {
    expect(parseComicWeeklyPull({ entries: [{ ...entry, ...invalid }] }, range)).toBeNull();
  });

  it("keeps store and cover evidence distinct and never guesses a missing date source", () => {
    for (const source of ["store", "cover", undefined, "published"]) {
      const parsed = parseComicWeeklyPull({ entries: [{ ...entry, releaseType: source }] }, range);
      expect(parsed?.[0]).toMatchObject({
        date: entry.date,
        parentId: entry.parentId,
        status: entry.status,
        releaseType: source === "store" || source === "cover" ? source : null,
      });
    }
  });

  it("groups days chronologically and series/issues naturally without mutating the response", () => {
    const parsed = parseComicWeeklyPull({ entries: [
      { ...entry, id: "late", date: "2026-11-06" },
      { ...entry, id: "ten", title: "Series #10" },
      { ...entry, id: "two" },
      { ...entry, id: "alpha", title: "Alpha #1", parentId: "series-alpha" },
    ] }, range)!;
    const before = parsed.map((row) => row.id);
    const groups = groupComicPullDays(parsed);
    expect(groups.map((group) => group.date)).toEqual(["2026-11-04", "2026-11-06"]);
    expect(groups[0]?.entries.map((row) => row.id)).toEqual(["alpha", "two", "ten"]);
    expect(parsed.map((row) => row.id)).toEqual(before);
  });

  it("preserves a valid leap day and rejects invalid requested week boundaries", () => {
    expect(parseComicWeeklyPull({ entries: [{ ...entry, date: "2028-02-29" }] },
      { start: "2028-02-28", end: "2028-03-05" })?.[0]?.date).toBe("2028-02-29");
    expect(parseComicWeeklyPull({ entries: [] }, { start: "2026-11", end: range.end })).toBeNull();
    expect(parseComicWeeklyPull({ entries: [] }, { start: range.end, end: range.start })).toBeNull();
  });
});
