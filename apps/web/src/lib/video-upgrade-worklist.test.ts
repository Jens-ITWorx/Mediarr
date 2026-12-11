import { describe, expect, it } from "vitest";
import type { VideoUpgradeCandidatesPage } from "@mediarr/contracts";
import { parseListSearch } from "./library-list.js";
import { assertVideoUpgradeContinuation, readVideoUpgradePage, videoUpgradeNextCursor, videoUpgradeQuality, videoUpgradeWindow } from "./video-upgrade-worklist.js";

const item = () => ({ card: { id: "11111111-1111-4111-8111-111111111111", title: "Fixture title", year: 2020, posterUrl: null, monitored: true }, episode: null,
  evidence: [{ slot: "default", currentQuality: "WEBDL-720p", targetQuality: "WEBDL-1080p", reason: "quality_cutoff" as const, currentScore: null, targetScore: null }], evidenceUnknown: false });
const page = (): VideoUpgradeCandidatesPage => ({ kind: "movie", q: "fixture", cursor: null, nextCursor: null, complete: true, scanned: 1, unknownEvidenceCount: 0, items: [item()] });
describe("bounded video upgrade worklist evidence", () => {
  it("binds pages to exact kind, title query and cursor without accepting malformed positive evidence", () => {
    expect(readVideoUpgradePage(page(), "movie", "fixture", null).items).toHaveLength(1);
    for (const [kind, q, cursor] of [["series", "fixture", null], ["movie", "foreign", null], ["movie", "fixture", "foreign-cursor"]] as const)
      expect(() => readVideoUpgradePage(page(), kind, q, cursor)).toThrow();
    for (const patch of [{ unknownEvidenceCount: 2 }, { scanned: 401 }, { items: [item(), item()], scanned: 2 }, { complete: false }])
      expect(() => readVideoUpgradePage({ ...page(), ...patch }, "movie", "fixture", null)).toThrow();
    const scored = { ...item(), evidence: [{ ...item().evidence[0]!, reason: "format_score", currentScore: 10, targetScore: 5 }] };
    expect(() => readVideoUpgradePage({ ...page(), items: [scored] }, "movie", "fixture", null)).toThrow();
  });
  it("keeps empty scan windows incomplete and detects cursor cycles while permitting an ordinary refetch", () => {
    const first = { ...page(), items: [], scanned: 400, unknownEvidenceCount: 400, complete: false, nextCursor: "next" };
    expect(readVideoUpgradePage(first, "movie", "fixture", null).complete).toBe(false);
    expect(() => assertVideoUpgradeContinuation(first, [first])).not.toThrow();
    expect(() => assertVideoUpgradeContinuation({ ...page(), cursor: "next", nextCursor: "last", complete: false }, [first])).not.toThrow();
    const second = { ...page(), cursor: "next", nextCursor: "last", complete: false };
    expect(() => assertVideoUpgradeContinuation({ ...page(), cursor: "last", nextCursor: "next", complete: false }, [first, second])).toThrow();
  });
  it("follows a fresh sequential-refetch chain when its continuation differs from the old cached chain", () => {
    const oldFirst = { ...page(), nextCursor: "old", complete: false }, oldLast = { ...page(), cursor: "old" };
    expect(videoUpgradeNextCursor(oldFirst, [oldFirst])).toBe("old");
    expect(videoUpgradeNextCursor(oldLast, [oldFirst, oldLast])).toBeUndefined();
    const freshFirst = { ...page(), nextCursor: "new", complete: false }, freshLast = { ...page(), cursor: "new" };
    expect(videoUpgradeNextCursor(freshFirst, [freshFirst])).toBe("new");
    expect(videoUpgradeNextCursor(freshLast, [freshFirst, freshLast])).toBeUndefined();
    expect(() => videoUpgradeNextCursor({ ...freshLast, nextCursor: "new", complete: false }, [freshFirst, { ...freshLast, nextCursor: "new", complete: false }])).toThrow();
  });
  it("deduplicates parent cards without pretending a page count is the whole library", () => {
    const result = videoUpgradeWindow([page(), { ...page(), cursor: "next", scanned: 400, unknownEvidenceCount: 20 }]);
    expect(result.items).toHaveLength(1); expect(result.scanned).toBe(401); expect(result.unknown).toBe(20);
    expect(result).not.toHaveProperty("total"); expect(result).not.toHaveProperty("filteredTotal");
  });
  it("describes an evicted-page window without blocking the next forward cursor", () => {
    const pages = Array.from({ length: 20 }, (_, index) => ({ ...page(), cursor: `cursor-${index + 1}`, nextCursor: `cursor-${index + 2}`, complete: false, items: [], scanned: 400, unknownEvidenceCount: 400 }));
    expect(videoUpgradeWindow(pages)).toMatchObject({ items: [], scanned: 8000, unknown: 8000, complete: false, windowed: true });
    expect(() => assertVideoUpgradeContinuation({ ...page(), cursor: "cursor-21", nextCursor: "cursor-22", complete: false }, pages)).not.toThrow();
  });
  it("keeps series proof bound to an explicit episode and renders recorded quality and format score goals", () => {
    expect(() => readVideoUpgradePage({ ...page(), kind: "series" }, "series", "fixture", null)).toThrow();
    const episode = { id: "22222222-2222-4222-8222-222222222222", seasonNumber: 1, episodeNumber: 2, title: "Fixture episode" };
    expect(readVideoUpgradePage({ ...page(), kind: "series", items: [{ ...item(), episode }] }, "series", "fixture", null).items[0]?.episode).toEqual(episode);
    expect(videoUpgradeQuality(item().evidence[0]!)).toBe("720p WEB → 1080p WEB");
    expect(videoUpgradeQuality({ ...item().evidence[0]!, reason: "format_score", currentScore: 5, targetScore: 10 })).toContain("format score 5 → 10");
  });
  it("remembers ordinary library view state alongside an explicit upgrade-mode URL flag", () => {
    expect(parseListSearch({ q: " fixture ", filter: "missing", sort: "size", order: "desc", upgrade: 1 })).toEqual({ q: "fixture", filter: "missing", sort: "size", order: "desc", upgrade: true });
    expect(parseListSearch({ upgrade: "unknown" })).toEqual({});
  });
});
