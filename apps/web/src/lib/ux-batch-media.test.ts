import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./api.js";
import { absPublicationState, groupAbsState, matchesAbsFilter } from "./audiobook-abs-status.js";
import { parseMusicLibrarySearch } from "./musicLibrarySearch.js";
import { conflictFields, conflictResolutions, sameChoice } from "./book-metadata-conflicts.js";
import { comicArtworkSweepActive, parseComicArtworkSweepReport } from "./comic-artwork-sweep.js";
import { episodeReplacementOutcome, isEpisodeReplacementReason } from "./episode-replacement.js";
import { albumDuplicatePairs, keepProposal, losslessShare } from "./music-album-duplicates.js";
import { editionFileMatches } from "./music-edition-match.js";
import { countByStatus, splitMusicUpcoming, type MusicUpcomingRelease } from "./music-upcoming.js";
import { coverGridByYear, periodicalIssueState } from "./periodical-cover-grid.js";
import { itemsToChange, runTableBulk, selectionState } from "./table-bulk.js";

const denied = () =>
  new ApiRequestError({ code: "EFFECT_DENIED", message: "blocked", correlationId: "c" } as never, 503);

describe("OM123 table bulk", () => {
  it("counts successes and failures and stops on an Observe refusal", async () => {
    const seen: number[] = [];
    const outcome = await runTableBulk([1, 2, 3, 4], async (n) => {
      seen.push(n);
      if (n === 1) throw new Error("conflict");
      if (n === 3) throw denied();
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(outcome).toEqual({ requested: 4, succeeded: 1, failed: 1, blocked: 2, observeBlocked: true });
  });
  it("only changes items whose state differs and reports selection state", () => {
    expect(itemsToChange([{ id: "a", monitored: true }, { id: "b", monitored: false }], true)).toEqual([
      { id: "b", monitored: false },
    ]);
    expect(selectionState(["a", "b"], new Set(["a", "b"]))).toBe("all");
    expect(selectionState(["a", "b"], new Set(["a"]))).toBe("some");
    expect(selectionState(["a", "b"], new Set())).toBe("none");
  });
});

describe("OM005 edition match", () => {
  const releases = [
    { releaseMbid: "a", trackCount: 10 },
    { releaseMbid: "b", trackCount: 12 },
    { releaseMbid: "c", trackCount: 14 },
  ];
  it("marks exact matches", () => {
    expect([...editionFileMatches(releases, 12)]).toEqual([["b", "exact"]]);
  });
  it("marks the nearest edition that holds every file when none is exact", () => {
    expect([...editionFileMatches(releases, 11)]).toEqual([["b", "closest"]]);
    expect(editionFileMatches(releases, 15).size).toBe(0);
  });
  it("marks nothing without files", () => {
    expect(editionFileMatches(releases, 0).size).toBe(0);
  });
});

describe("OM006 album duplicates", () => {
  const album = { albumId: "a1", artistId: "x", albumTitle: "Album", albumType: "album", releaseYear: 2001 };
  const single = { albumId: "s1", artistId: "x", albumTitle: "Single", albumType: "single", releaseYear: 2000 };
  it("folds recording groups into album pairs with the album on the left", () => {
    const pairs = albumDuplicatePairs([
      { artistName: "X", releases: [single, album] },
      { artistName: "X", releases: [album, single] },
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.left.albumId).toBe("a1");
    expect(pairs[0]!.shared).toBe(2);
  });
  it("proposes lossless, then bitrate, then completeness, else nothing", () => {
    const flac = { albumType: "single", trackCount: 2, fileCount: 2, formats: [{ format: "flac", count: 2 }], averageBitrate: { bps: 900_000, estimated: false, files: 2 } };
    const mp3 = { albumType: "album", trackCount: 10, fileCount: 10, formats: [{ format: "mp3", count: 10 }], averageBitrate: { bps: 320_000, estimated: false, files: 10 } };
    expect(losslessShare(flac)).toBe(1);
    expect(keepProposal(mp3, flac)).toEqual({ keep: "right", reason: "lossless" });
    const mp3low = { ...mp3, averageBitrate: { bps: 128_000, estimated: false, files: 10 } };
    expect(keepProposal(mp3low, mp3)).toEqual({ keep: "right", reason: "bitrate" });
    const partial = { ...mp3, fileCount: 5 };
    expect(keepProposal(partial, mp3)).toEqual({ keep: "right", reason: "complete" });
    expect(keepProposal(mp3, mp3)).toBeNull();
  });
});

describe("OM008 new and upcoming", () => {
  const release = (id: string, date: string, upcoming: boolean, status: MusicUpcomingRelease["status"]): MusicUpcomingRelease => ({
    albumId: id, artistId: "x", artistName: "X", title: id, albumType: "album", releaseDate: date, upcoming, status,
  });
  it("splits recent (newest first) from upcoming (soonest first) and filters by status", () => {
    const list = [
      release("a", "2026-10-20", false, "present"),
      release("b", "2026-11-01", false, "wanted"),
      release("c", "2026-12-20", true, "wanted"),
      release("d", "2026-11-20", true, "ignored"),
    ];
    const all = splitMusicUpcoming(list);
    expect(all.recent.map((r) => r.albumId)).toEqual(["b", "a"]);
    expect(all.upcoming.map((r) => r.albumId)).toEqual(["d", "c"]);
    expect(splitMusicUpcoming(list, "wanted").upcoming.map((r) => r.albumId)).toEqual(["c"]);
    expect(countByStatus(list)).toEqual({ present: 1, wanted: 2, ignored: 1 });
  });
});

describe("OM029 metadata conflicts", () => {
  const fields = [
    { field: "title", value: "A", sourceProvider: "manual", candidates: [{ value: "B", sourceProvider: "openlibrary" }] },
    { field: "subjects", value: ["x"], sourceProvider: "openlibrary", candidates: [] },
  ];
  it("sends only decided conflict fields with the value that was seen", () => {
    expect(conflictFields(fields)).toHaveLength(1);
    expect(conflictResolutions(fields, {})).toEqual([]);
    expect(conflictResolutions(fields, { title: { kind: "candidate", provider: "openlibrary" } })).toEqual([
      { field: "title", expectedValue: "A", choice: "candidate", provider: "openlibrary" },
    ]);
    expect(conflictResolutions(fields, { title: { kind: "current" }, subjects: { kind: "current" } })).toEqual([
      { field: "title", expectedValue: "A", choice: "current" },
    ]);
    expect(conflictResolutions(fields, { title: { kind: "candidate", provider: "gone" } })).toEqual([]);
    expect(sameChoice({ kind: "candidate", provider: "p" }, { kind: "candidate", provider: "p" })).toBe(true);
    expect(sameChoice(undefined, { kind: "current" })).toBe(false);
  });
});

describe("OM048 Audiobookshelf status", () => {
  it("is unknown without an integration and honest otherwise", () => {
    expect(absPublicationState(false, null)).toBeNull();
    expect(absPublicationState(true, undefined)).toBeNull();
    expect(absPublicationState(true, null)).toBe("notPublished");
    expect(absPublicationState(true, { state: "published" })).toBe("published");
    expect(absPublicationState(true, { state: "skipped" })).toBe("skipped");
    expect(groupAbsState(["notPublished", "published"])).toBe("published");
    expect(groupAbsState([null, "skipped"])).toBe("skipped");
    expect(groupAbsState([null])).toBeNull();
    expect(parseMusicLibrarySearch({ tab: "new" })).toEqual({ tab: "new" });
    expect(matchesAbsFilter("published", "notPublished")).toBe(false);
    expect(matchesAbsFilter(null, "all")).toBe(true);
  });
});

describe("OM063 comic covers job", () => {
  it("accepts only a complete report and knows when the job runs", () => {
    expect(parseComicArtworkSweepReport({ considered: 3, covered: 1, noCover: 1, failed: 1, remaining: 0, skipped: null })).not.toBeNull();
    expect(parseComicArtworkSweepReport({ considered: 3 })).toBeNull();
    expect(parseComicArtworkSweepReport({ considered: 0, covered: 0, noCover: 0, failed: 0, remaining: 0, skipped: "x" })).toBeNull();
    expect(comicArtworkSweepActive({ status: "running" })).toBe(true);
    expect(comicArtworkSweepActive({ status: "succeeded" })).toBe(false);
    expect(comicArtworkSweepActive(null)).toBe(false);
  });
});

describe("OM105 periodical cover grid", () => {
  it("groups by year, newest first, undated last", () => {
    const issue = (id: string, publishedAt: string | null) => ({ identityId: id, publishedAt, fileAssetId: null, wanted: false, monitored: false });
    const groups = coverGridByYear([issue("a", "2024-03-01"), issue("b", null), issue("c", "2025-01-01"), issue("d", "2024-06-01")]);
    expect(groups.map((g) => g.year)).toEqual([2025, 2024, null]);
    expect(groups[1]!.issues.map((i) => i.identityId)).toEqual(["d", "a"]);
  });
  it("names one state per issue", () => {
    expect(periodicalIssueState({ fileAssetId: "f", wanted: true, monitored: true })).toBe("downloaded");
    expect(periodicalIssueState({ fileAssetId: null, wanted: true, monitored: true })).toBe("wanted");
    expect(periodicalIssueState({ fileAssetId: null, wanted: false, monitored: true })).toBe("notWanted");
    expect(periodicalIssueState({ fileAssetId: null, wanted: false, monitored: false })).toBe("skipped");
  });
});

describe("FS092 episode replacement", () => {
  it("knows its reasons and reads the outcome honestly", () => {
    expect(isEpisodeReplacementReason("bad_sync")).toBe(true);
    expect(isEpisodeReplacementReason("delete")).toBe(false);
    expect(episodeReplacementOutcome({ blocked: { releaseTitle: "Show.S01E01" }, grabbed: false })).toEqual({
      blockedTitle: "Show.S01E01",
      grabbed: false,
    });
    expect(episodeReplacementOutcome({ blocked: null, grabbed: true })).toEqual({ blockedTitle: null, grabbed: true });
    expect(episodeReplacementOutcome({})).toBeNull();
  });
});
