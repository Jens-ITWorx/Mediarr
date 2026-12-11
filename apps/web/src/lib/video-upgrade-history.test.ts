import { describe, expect, it } from "vitest";
import { readVideoUpgradeHistory, readVideoRecentUpgrades, recordedUpgradeQuality, recordedUpgradeScore, videoHistoryNextCursor, videoRecentUpgradesNextCursor } from "./video-upgrade-history.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const facts = { quality: "Bluray-1080p", qualitySource: "recorded-import", formatScore: 0, formatScoreSource: "canonical-admission" };
const entry = (n = 3, patch: Record<string, unknown> = {}) => ({ id: id(n), kind: "movie", parentId: id(1), itemId: id(1), editionId: id(2), slot: "main", episode: null, recordedAt: `2026-11-0${n}T12:00:00.000Z`, outcome: "upgraded", reason: "quality_upgrade", before: facts, after: { ...facts, quality: "Remux-2160p" }, policyDigest: "a".repeat(64), verification: "journal-recorded", ...patch });
const history = (entries = [entry()], cursor: string | null = null, nextCursor: string | null = null) => ({ kind: "movie", id: id(1), entries, cursor, nextCursor, complete: nextCursor === null, coverage: "captured-records-only" });
const recent = (n = 3, cursor: string | null = null, nextCursor: string | null = null) => ({ kind: "movie", q: "", cursor, nextCursor, complete: nextCursor === null, coverage: "captured-records-only", window: { since: "2026-10-31T12:00:00.000Z", asOf: "2026-11-07T12:00:00.000Z" }, items: [{ card: { id: id(n), title: "Recorded title", year: 2026, posterUrl: null, monitored: true }, latestUpgrade: entry(n, { parentId: id(n), itemId: id(n) }) }] });
describe("FS068 captured-only history and unknown facts", () => {
  it("retains unknown/zero distinctions and never derives an upgrade or loss from nullable scores", () => {
    expect(recordedUpgradeScore(null)).toBe("Unknown"); expect(recordedUpgradeScore(0)).toBe("0");
    expect(recordedUpgradeQuality(null)).toBe("Unknown"); expect(recordedUpgradeQuality("Remux-2160p")).toContain("Remux");
    const unconfirmed = entry(3, { outcome: "replacement_unconfirmed", reason: "admission_unknown", policyDigest: null, before: { quality: null, qualitySource: "unknown", formatScore: null, formatScoreSource: "unknown" } });
    expect(readVideoUpgradeHistory(history([unconfirmed]), "movie", id(1), null).entries[0]?.outcome).toBe("replacement_unconfirmed");
  });
  it("validates exact resource/cursor/proof classification and permits honest empty captured history", () => {
    expect(readVideoUpgradeHistory(history([]), "movie", id(1), null).entries).toEqual([]);
    expect(() => readVideoUpgradeHistory(history(), "series", id(1), null)).toThrow();
    expect(() => readVideoUpgradeHistory(history(), "movie", id(9), null)).toThrow();
    expect(() => readVideoUpgradeHistory(history(), "movie", id(1), "foreign")).toThrow();
    expect(() => readVideoUpgradeHistory(history([entry(3, { policyDigest: null })]), "movie", id(1), null)).toThrow();
  });
  it("requires descending recorded time and ID while preventing duplicate/cyclic continuations", () => {
    const first = readVideoUpgradeHistory(history([entry(3)], null, "next"), "movie", id(1), null), second = readVideoUpgradeHistory(history([entry(2)], "next"), "movie", id(1), "next");
    expect(videoHistoryNextCursor(first, [first])).toBe("next"); expect(videoHistoryNextCursor(second, [first, second])).toBeUndefined();
    expect(() => readVideoUpgradeHistory(history([entry(2), entry(3)]), "movie", id(1), null)).toThrow();
    const duplicate = readVideoUpgradeHistory(history([entry(3)], "next"), "movie", id(1), "next");
    expect(() => videoHistoryNextCursor(duplicate, [first, duplicate])).toThrow();
    const cycle = { ...second, nextCursor: "next", complete: false };
    expect(() => videoHistoryNextCursor(cycle, [first, cycle])).toThrow();
  });
  it("preserves exact series episode identity and all three recorded proof outcomes", () => {
    for (const outcome of ["upgraded", "old_retained", "replacement_unconfirmed"]) {
      const value = { ...history(), kind: "series", entries: [entry(3, { kind: "series", itemId: id(9), episode: { id: id(9), seasonNumber: 0, episodeNumber: 1, title: null }, outcome, reason: outcome === "upgraded" ? "quality_upgrade" : outcome === "old_retained" ? "old_retained" : "admission_unknown" })] };
      expect(readVideoUpgradeHistory(value, "series", id(1), null).entries[0]?.episode?.seasonNumber).toBe(0);
    }
  });
});
describe("FS072 recorded positive title pages", () => {
  it("binds kind/query/cursor, excludes unconfirmed entries and pins the exact read window", () => {
    const first = readVideoRecentUpgrades(recent(3, null, "next"), "movie", "", null), second = readVideoRecentUpgrades(recent(2, "next"), "movie", "", "next");
    expect(videoRecentUpgradesNextCursor(second, [first, second])).toBeUndefined();
    expect(() => readVideoRecentUpgrades(recent(), "movie", "other", null)).toThrow();
    const unconfirmed = recent(); unconfirmed.items[0]!.latestUpgrade.outcome = "replacement_unconfirmed";
    expect(() => readVideoRecentUpgrades(unconfirmed, "movie", "", null)).toThrow();
    const drift = { ...second, window: { ...second.window, asOf: "2026-11-08T12:00:00.000Z" } };
    expect(() => videoRecentUpgradesNextCursor(drift, [first, drift])).toThrow();
  });
  it("does not silently deduplicate cards or accept reversed public ordering across pages", () => {
    const first = readVideoRecentUpgrades(recent(3, null, "next"), "movie", "", null), duplicate = readVideoRecentUpgrades(recent(3, "next"), "movie", "", "next"), newer = readVideoRecentUpgrades(recent(4, "next"), "movie", "", "next");
    expect(() => videoRecentUpgradesNextCursor(duplicate, [first, duplicate])).toThrow();
    expect(() => videoRecentUpgradesNextCursor(newer, [first, newer])).toThrow();
  });
  it("validates fresh refetch chains independently from an older cached pinned window", () => {
    const first = readVideoRecentUpgrades(recent(3, null, "next"), "movie", "", null), second = readVideoRecentUpgrades(recent(2, "next"), "movie", "", "next");
    const fresh = { ...first, window: { since: "2026-11-01T12:00:00.000Z", asOf: "2026-11-08T12:00:00.000Z" } };
    expect(videoRecentUpgradesNextCursor(fresh, [fresh])).toBe("next");
    expect(videoRecentUpgradesNextCursor({ ...second, window: fresh.window }, [fresh, { ...second, window: fresh.window }])).toBeUndefined();
  });
});


it("keeps advancing empty windows incomplete without inventing an exhaustive zero", () => {
  const page = readVideoUpgradeHistory(history([], null, "older"), "movie", id(1), null);
  expect(page.complete).toBe(false); expect(videoHistoryNextCursor(page, [page])).toBe("older");
  const empty = { ...recent(), items: [], nextCursor: "older", complete: false };
  const parsed = readVideoRecentUpgrades(empty, "movie", "", null);
  expect(parsed.complete).toBe(false); expect(videoRecentUpgradesNextCursor(parsed, [parsed])).toBe("older");
});
