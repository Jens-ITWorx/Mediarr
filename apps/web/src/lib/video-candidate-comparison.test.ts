import { describe, expect, it } from "vitest";
import type { VideoComparison } from "@mediarr/contracts";
import { comparisonScoreDelta, comparisonSizeDelta, readVideoComparison, unconfirmedVideoFeatures, videoComparisonEligibility, videoComparisonPath, type VideoSearchTicket } from "./video-candidate-comparison.js";
const id = "00000000-0000-4000-8000-000000000001", fileId = "00000000-0000-4000-8000-000000000002";
const ticket: VideoSearchTicket = { resourceRef: `movie:${id}`, representationTag: "4k + NL", attemptId: id, snapshotId: fileId, configFingerprint: "a".repeat(16) };
const baseline: VideoComparison = { version: 1, ...ticket, representationTag: ticket.representationTag, representationSlotKey: null,
  selection: { kind: "movie", parentId: id, itemId: id, editionId: fileId, slotKey: "4k", representationId: null },
  capturedAt: "2026-11-08T01:00:00.000Z", fingerprint: "b".repeat(64), policyDigest: "c".repeat(64), state: "recorded", complete: true, ownershipComplete: true, reasons: [],
  size: { bytes: 1024, basis: "recorded-media-bytes", physicalIdentityComplete: true, deduplicatedAliases: 0 },
  files: [{ id: fileId, quality: "WEBDL-1080p", video: { width: 1920, height: 800, codec: "hevc", state: "known" }, audio: { languages: ["nl"], codecs: ["eac3"], state: "known", languageState: "known", codecState: "known", source: "recorded-analysis", atmos: "unknown" }, subtitles: { embedded: ["en"], external: ["nl"], state: "known", embeddedState: "known", externalState: "known" }, formatScore: 0, formatScoreSource: "live-explicit-ids" }],
  candidateGroups: [{ groupKey: "candidate", comparable: true, reason: null }], candidateGroupsComplete: true };
describe("recorded video baseline versus release claims", () => {
  it("encodes exact immutable selection identifiers and rejects foreign request echoes", () => {
    const query = new URL(videoComparisonPath(ticket), "http://fixture").searchParams;
    expect(query.get("representationTag")).toBe("4k + NL");
    expect(readVideoComparison(baseline, ticket)).toEqual(baseline);
    for (const change of [{ resourceRef: `movie:${fileId}` }, { representationTag: "other" }, { representationSlotKey: "other" }, { attemptId: fileId }, { snapshotId: id }, { configFingerprint: "d".repeat(16) }]) expect(readVideoComparison({ ...baseline, ...change }, ticket)).toBeNull();
  });
  it("requires ownership-complete fingerprint and exact candidate membership before reviewed Grab", () => {
    expect(videoComparisonEligibility(baseline, "candidate").review?.fingerprint).toBe(baseline.fingerprint);
    expect(videoComparisonEligibility(baseline, "foreign").lane).toBe("blocked");
    expect(videoComparisonEligibility({ ...baseline, candidateGroupsComplete: false }, "candidate").lane).toBe("blocked");
    expect(videoComparisonEligibility({ ...baseline, fingerprint: null, state: "unknown", ownershipComplete: false }, "candidate").lane).toBe("blocked");
  });
  it("keeps explicit pack scope in a separate legacy lane and never treats scope_unknown as pack", () => {
    const pack: VideoComparison = { ...baseline, candidateGroups: [{ groupKey: "candidate", comparable: false, reason: "pack" }] };
    expect(videoComparisonEligibility(pack, "candidate")).toEqual({ lane: "pack", review: null });
    expect(comparisonSizeDelta(pack, { groupKey: "candidate", sizeBytes: 10240 })).toBeNull();
    expect(videoComparisonEligibility({ ...pack, candidateGroups: [{ groupKey: "candidate", comparable: false, reason: "scope_unknown" }] }, "candidate").lane).toBe("blocked");
    expect(videoComparisonEligibility({ ...pack, state: "stale-search", fingerprint: null, ownershipComplete: false }, "candidate").lane).toBe("blocked");
  });
  it("preserves signed/zero size and CF deltas, keeping null/overflow/incomparable unknown", () => {
    expect(comparisonSizeDelta(baseline, { groupKey: "candidate", sizeBytes: 2048 })).toBe(1024);
    expect(comparisonSizeDelta(baseline, { groupKey: "candidate", sizeBytes: 1024 })).toBe(0);
    expect(comparisonSizeDelta(baseline, { groupKey: "candidate", sizeBytes: 0 })).toBe(-1024);
    expect(comparisonSizeDelta({ ...baseline, size: { ...baseline.size, bytes: null } }, { groupKey: "candidate", sizeBytes: 10 })).toBeNull();
    expect(comparisonSizeDelta(baseline, { groupKey: "candidate", sizeBytes: Infinity })).toBeNull();
    expect(comparisonScoreDelta(0, -10)).toBe(-10);
    expect(comparisonScoreDelta(-10, 0)).toBe(10);
    expect(comparisonScoreDelta(null, 10)).toBeNull();
    expect(comparisonScoreDelta(-Number.MAX_VALUE, Number.MAX_VALUE)).toBeNull();
  });
  it("retains positive current language correction and sidecars despite independently stale probe facets", () => {
    const file = baseline.files[0]!;
    const value: VideoComparison = { ...baseline, complete: false, files: [{ ...file, audio: { ...file.audio, state: "stale", source: "live-operator-correction", codecState: "stale" }, subtitles: { ...file.subtitles, state: "stale", embeddedState: "stale" } }] };
    expect(unconfirmedVideoFeatures(value)).toEqual({ audio: ["nl"], subtitles: ["nl"] });
    expect(value.files[0]!.audio.atmos).toBe("unknown");
  });
  it("retains positive partial evidence while unknown empty arrays and generic candidate tokens prove no absence", () => {
    const file = baseline.files[0]!;
    const value: VideoComparison = { ...baseline, files: [{ ...file, audio: { ...file.audio, languageState: "unknown" }, subtitles: { ...file.subtitles, embeddedState: "unknown", externalState: "unknown" } }] };
    expect(unconfirmedVideoFeatures(value)).toEqual({ audio: ["nl"], subtitles: ["en", "nl"] });
    expect(unconfirmedVideoFeatures({ ...value, files: [{ ...value.files[0]!, audio: { ...value.files[0]!.audio, languages: [] }, subtitles: { ...value.files[0]!.subtitles, embedded: [], external: [] } }] })).toEqual({ audio: [], subtitles: [] });
    // No candidate language input exists here: generic title NL can never suppress the recorded warning.
    expect(unconfirmedVideoFeatures(baseline).audio).toEqual(["nl"]);
  });
  it("requires coherent bounded schema evidence rather than duplicate files or invented certainty", () => {
    expect(readVideoComparison({ ...baseline, files: [...baseline.files, ...baseline.files] }, ticket)).toBeNull();
    const file = baseline.files[0]!;
    expect(readVideoComparison({ ...baseline, files: [{ ...file, audio: { ...file.audio, atmos: "present" } }] }, ticket)).toBeNull();
    expect(readVideoComparison({ ...baseline, fingerprint: null }, ticket)).toBeNull();
  });
});
