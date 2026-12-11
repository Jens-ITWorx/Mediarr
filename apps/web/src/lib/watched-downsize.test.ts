import { expect, it } from "vitest";
import { downsizePayload, isDownsizeRetirement, readDownsizePreview, readDownsizeProfiles, readDownsizeProposals, readDownsizeSettings } from "./watched-downsize.js";
const profileId = "11111111-2222-4333-8444-555555555555", sourceId = "22222222-2222-4333-8444-555555555555", sourceFileId = "33333333-2222-4333-8444-555555555555", targetFileId = "44444444-2222-4333-8444-555555555555";
const proposal = { sourceRepresentationId: sourceId, sourceFileAssetId: sourceFileId, resourceRef: `movie:${profileId}`, title: "Movie", targetSlotKey: "hd", state: "requires-current-review" as const };
function settings() { return { profileId, enabled: true, valid: true, reason: null, sourceSlotKey: "uhd", targetSlotKey: "hd", revision: "a".repeat(64), watchScope: "current-recorded-media-server-file", workflow: "separate-slot-then-reviewed-retention", automaticDeletion: false }; }
function preview() { return { profileId, ...proposal, watchScope: "current-recorded-media-server-file", immediateFreedBytes: 0, purgeYieldBytes: null, requiresConfirmation: true, revision: "b".repeat(64), sourceBytes: 1000, sourceFile: { fileAssetId: sourceFileId, fileName: "Original.mkv", bytes: 1000, width: 3840, height: 2160, analyzedAt: "2026-11-16T12:00:00Z", importQualityClaim: "Remux-2160p" }, state: "ready-to-review-retirement", targetFile: { fileAssetId: targetFileId, fileName: "Replacement.mkv", bytes: 400, width: 1920, height: 1080, analyzedAt: "2026-11-16T12:00:00Z", importQualityClaim: "WEBDL-1080p" }, targetBytes: 400, copySizeReductionBytes: 600, search: null }; }
it("keeps explicit source/target slots and a recorded settings revision; rejects automatic-deletion or alias guesses", () => {
  const saved = readDownsizeSettings(settings(), profileId)!; expect(saved).not.toBeNull(); expect(readDownsizeSettings({ ...settings(), automaticDeletion: true }, profileId)).toBeNull();
  const profiles = readDownsizeProfiles({ profiles: [{ id: profileId, name: "Video", domain: "movie", slots: [{ key: "uhd", label: "UHD" }, { key: "hd", label: "HD" }] }] })!;
  expect(downsizePayload({ enabled: true, sourceSlotKey: "uhd", targetSlotKey: "hd" }, saved, profiles[0]!)).toEqual({ enabled: true, sourceSlotKey: "uhd", targetSlotKey: "hd", expectedRevision: "a".repeat(64) });
  expect(downsizePayload({ enabled: true, sourceSlotKey: "uhd", targetSlotKey: "uhd" }, saved, profiles[0]!)).toBeNull(); expect(downsizePayload({ enabled: true, sourceSlotKey: "uhd", targetSlotKey: "guessed" }, saved, profiles[0]!)).toBeNull();
});
it("treats bounded indexed proposals as review-only with opaque forward continuation", () => {
  const page = { proposals: [proposal], nextCursor: "opaque", complete: false, scanned: 200, requiresFreshReview: true, reason: null };
  expect(readDownsizeProposals(page, "hd")).not.toBeNull(); expect(readDownsizeProposals({ ...page, complete: true }, "hd")).toBeNull(); expect(readDownsizeProposals(page, "another-slot")).toBeNull(); expect(readDownsizeProposals({ ...page, scanned: 201 }, "hd")).toBeNull(); expect(readDownsizeProposals({ ...page, proposals: [], scanned: 200 }, "hd")?.nextCursor).toBe("opaque");
});
it("requires two distinct actual file records and exact copy-size differences; never accepts free-space estimates as proof", () => {
  expect(readDownsizePreview(preview(), profileId, proposal)).not.toBeNull();
  expect(readDownsizePreview({ ...preview(), immediateFreedBytes: 600 }, profileId, proposal)).toBeNull(); expect(readDownsizePreview({ ...preview(), copySizeReductionBytes: 601 }, profileId, proposal)).toBeNull();
  const same = preview(); same.targetFile.fileAssetId = sourceFileId; expect(readDownsizePreview(same, profileId, proposal)).toBeNull();
  const wrong = preview(); wrong.targetFile.importQualityClaim = "WEBDL-720p"; expect(readDownsizePreview(wrong, profileId, proposal)).toBeNull();
  expect(readDownsizePreview(preview(), profileId, { ...proposal, sourceFileAssetId: targetFileId })).toBeNull();
});
it("permits only the canonical target-slot search handoff when no replacement exists", () => {
  const missing = { ...preview(), state: "needs-target", targetFile: null, targetBytes: null, copySizeReductionBytes: null, search: { resourceRef: proposal.resourceRef, representationSlotKey: "hd", representationTag: "hd" } };
  expect(readDownsizePreview(missing, profileId, proposal)?.state).toBe("needs-target"); expect(readDownsizePreview({ ...missing, search: { ...missing.search, representationTag: "alias" } }, profileId, proposal)).toBeNull();
});
it("requires a real queued job acknowledgement and preserves non-executed outcomes", () => {
  expect(isDownsizeRetirement({ status: "queued", reason: null, jobId: profileId })).toBe(true); expect(isDownsizeRetirement({ status: "queued", reason: null })).toBe(false); expect(isDownsizeRetirement({ status: "plan_only", reason: "planning-only" })).toBe(true); expect(isDownsizeRetirement({ status: "review_required", reason: null })).toBe(true);
});
