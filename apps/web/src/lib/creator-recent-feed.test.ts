import { describe, expect, it } from "vitest";
import { combineCreatorRecentPages, creatorRecentDuration, parseCreatorRecentPage } from "./creator-recent-feed.js";
const item = (n: number, publishedAt: string | null = "2026-11-07T00:00:00.000Z") => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, title: `Media ${n}`, creator: { id: "11111111-1111-4111-8111-111111111111", name: "Creator" }, publishedAt, durationSeconds: null, contentKind: "video", status: "discovered" as const, artworkUrl: null });
const page = (items: unknown[] = [item(1)], patch: Record<string, unknown> = {}) => ({ scope: "registered-creators", order: "publication-desc-id-asc-unknown-last", readAt: "2026-11-07T12:00:00.000Z", windowStartedAt: "2026-11-07T12:00:00.000Z", pageSize: 24, items, nextCursor: null, ...patch });
describe("current registered creator feed evidence", () => {
  it("accepts a genuinely empty terminal page and unknown dates/duration", () => {
    expect(parseCreatorRecentPage(page([]))?.items).toEqual([]);
    expect(parseCreatorRecentPage(page([item(1), item(2, null)]))?.items[1]?.publishedAt).toBeNull();
  });
  it("rejects malformed responses, invented on-disk status and external artwork", () => {
    expect(parseCreatorRecentPage({})).toBeNull();
    expect(parseCreatorRecentPage(page([{ ...item(1), status: "downloaded" }]))).toBeNull();
    expect(parseCreatorRecentPage(page([{ ...item(1), artworkUrl: "https://example.invalid/thumbnail" }]))).toBeNull();
    expect(parseCreatorRecentPage(page([{ ...item(1), durationSeconds: -1 }]))).toBeNull();
  });
  it("rejects duplicate identities, ascending dates, wrong ties and short nonterminal pages", () => {
    expect(parseCreatorRecentPage(page([item(1), item(1)]))).toBeNull();
    expect(parseCreatorRecentPage(page([item(2), item(1)]))).toBeNull();
    expect(parseCreatorRecentPage(page([item(1, null), item(2)]))).toBeNull();
    expect(parseCreatorRecentPage(page([item(1)], { nextCursor: "next" }))).toBeNull();
  });
  it("retains ordered continuation including unknown dates, refusing live-page overlaps and window drift", () => {
    const first = parseCreatorRecentPage(page([item(1)], { pageSize: 1, nextCursor: "next" }))!;
    const next = parseCreatorRecentPage(page([item(2, null)]))!;
    expect(combineCreatorRecentPages([first, next])?.map(row => row.id)).toEqual([item(1).id, item(2).id]);
    expect(combineCreatorRecentPages([first, first])).toBeNull();
    expect(combineCreatorRecentPages([next, first])).toBeNull();
    expect(combineCreatorRecentPages([first, { ...next, windowStartedAt: "2026-11-07T13:00:00.000Z" }])).toBeNull();
  });
  it("preserves real zero duration while unknown, negative and nonfinite stay unknown", () => {
    expect(creatorRecentDuration(0)).toBe("0:00");
    expect(creatorRecentDuration(3661.8)).toBe("1:01:01");
    for (const value of [null, -1, Infinity, NaN]) expect(creatorRecentDuration(value)).toBeNull();
  });
});
