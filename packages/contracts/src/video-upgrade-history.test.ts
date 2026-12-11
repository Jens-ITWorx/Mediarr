import { describe, expect, it } from "vitest";
import { videoUpgradeHistoryEntrySchema, videoUpgradeHistoryPageSchema, videoRecentUpgradesPageSchema, videoRecentUpgradesQuerySchema } from "./video-upgrade-history.js";

const parent = "11111111-1111-4111-8111-111111111111", id = "22222222-2222-4222-8222-222222222222", episode = "33333333-3333-4333-8333-333333333333";
const facts = (quality: string | null, score: number | null = null) => ({ quality, qualitySource: quality === null ? "unknown" : "recorded-import", formatScore: score, formatScoreSource: score === null ? "unknown" : "canonical-admission" });
const entry = () => ({ id, kind: "movie", parentId: parent, itemId: parent, editionId: null, slot: "default", episode: null, recordedAt: "2026-11-07T12:00:00.000Z", outcome: "upgraded", reason: "quality_upgrade", before: facts("WEBDL-720p"), after: facts("Bluray-1080p"), policyDigest: "a".repeat(64), verification: "journal-recorded" });
const detail = () => ({ kind: "movie", id: parent, cursor: null, nextCursor: null, complete: true, coverage: "captured-records-only", entries: [entry()] });
const recent = () => ({ kind: "movie", q: "", window: { since: "2026-10-31T12:00:00.000Z", asOf: "2026-11-07T12:00:00.000Z" }, cursor: null, nextCursor: null, complete: true, coverage: "captured-records-only", items: [{ card: { id: parent, title: "Recorded Movie", year: null, posterUrl: null, monitored: true }, latestUpgrade: entry() }] });

describe("recorded video upgrade contracts", () => {
  it("binds replacement filenames to explicit identities and rejects paths, duplicate identities and invented dispositions", () => {
    const binding = { status: "recorded", oldFiles: [{ assetId: id, fileName: "Old.720p.mkv", quality: "WEBDL-720p", disposition: "recycled" }],
      newFile: { assetId: episode, fileName: "New.1080p.mkv", quality: "Bluray-1080p" } };
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), replacement: binding }).success).toBe(true);
    for (const invalid of [{ ...binding, oldFiles: [{ ...binding.oldFiles[0], fileName: "../secret.mkv" }] },
      { ...binding, oldFiles: [...binding.oldFiles, ...binding.oldFiles] },
      { ...binding, oldFiles: [{ ...binding.oldFiles[0], disposition: "deleted" }] }])
      expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), replacement: invalid }).success).toBe(false);
  });
  it("accepts recorded quality provenance without a current-disk verification claim", () => { expect(videoUpgradeHistoryEntrySchema.safeParse(entry()).success).toBe(true); expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), verification: "fresh-content-verified" }).success).toBe(false); });
  it("unknown quality/score stay null; missing evidence cannot become a zero or upgrade", () => {
    const unknown = { ...entry(), outcome: "replacement_unconfirmed", reason: "admission_unknown", before: facts(null), after: facts(null), policyDigest: null };
    expect(videoUpgradeHistoryEntrySchema.safeParse(unknown).success).toBe(true);
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...unknown, outcome: "upgraded", reason: "quality_upgrade" }).success).toBe(false);
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...unknown, before: { ...facts(null), formatScore: 0 } }).success).toBe(false);
  });
  it("CF-only positive requires known strictly improving recorded canonical scores", () => {
    const cf = { ...entry(), reason: "format_score_upgrade", before: facts("Bluray-1080p", 20), after: facts("Bluray-1080p", 30) };
    expect(videoUpgradeHistoryEntrySchema.safeParse(cf).success).toBe(true);
    for (const score of [null, 20, 10]) expect(videoUpgradeHistoryEntrySchema.safeParse({ ...cf, after: facts("Bluray-1080p", score) }).success).toBe(false);
  });
  it("retained/unconfirmed cannot carry a positive reason", () => {
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), outcome: "old_retained", reason: "old_retained" }).success).toBe(true);
    for (const outcome of ["old_retained", "replacement_unconfirmed"]) expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), outcome }).success).toBe(false);
  });
  it("Series evidence binds the exact episode and Movie binds its own title", () => {
    const series = { ...entry(), kind: "series", itemId: episode, episode: { id: episode, seasonNumber: 1, episodeNumber: 2, title: null } };
    expect(videoUpgradeHistoryEntrySchema.safeParse(series).success).toBe(true);
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...series, episode: { ...series.episode, id: parent } }).success).toBe(false);
    expect(videoUpgradeHistoryEntrySchema.safeParse({ ...entry(), itemId: episode }).success).toBe(false);
  });
  it("detail rejects foreign/duplicate entries and false exhaustion", () => {
    expect(videoUpgradeHistoryPageSchema.safeParse(detail()).success).toBe(true);
    expect(videoUpgradeHistoryPageSchema.safeParse({ ...detail(), entries: [entry(), entry()] }).success).toBe(false);
    expect(videoUpgradeHistoryPageSchema.safeParse({ ...detail(), id: episode }).success).toBe(false);
    expect(videoUpgradeHistoryPageSchema.safeParse({ ...detail(), nextCursor: "more" }).success).toBe(false);
    expect(videoUpgradeHistoryPageSchema.safeParse({ ...detail(), entries: [], nextCursor: "more", complete: false }).success).toBe(true);
  });
  it("recent is deduplicated positive parents within the pinned window, without totals", () => {
    const page = recent(); expect(videoRecentUpgradesPageSchema.safeParse(page).success).toBe(true);
    expect(videoRecentUpgradesPageSchema.safeParse({ ...page, total: 1 }).success).toBe(false);
    expect(videoRecentUpgradesPageSchema.safeParse({ ...page, items: [...page.items, ...page.items] }).success).toBe(false);
    expect(videoRecentUpgradesPageSchema.safeParse({ ...page, items: [{ ...page.items[0]!, latestUpgrade: { ...entry(), outcome: "replacement_unconfirmed", reason: "admission_unknown" } }] }).success).toBe(false);
    expect(videoRecentUpgradesPageSchema.safeParse({ ...page, window: { ...page.window, since: "2026-11-07T12:01:00.000Z" } }).success).toBe(false);
  });
  it("read bounds are enforced and the default window is seven days", () => {
    expect(videoRecentUpgradesQuerySchema.parse({ kind: "movie" })).toMatchObject({ days: 7, limit: 25, q: "" });
    for (const bad of [{ limit: 26 }, { days: 0 }, { days: 366 }, { q: "a".repeat(201) }]) expect(videoRecentUpgradesQuerySchema.safeParse({ kind: "movie", ...bad }).success).toBe(false);
  });
});
