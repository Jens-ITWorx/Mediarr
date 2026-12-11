import type { ColdArchiveAdvice } from "./cold-archive.js";
const resourceRef = "movie:11111111-1111-4111-8111-111111111111";
export const coldAdvice: ColdArchiveAdvice = {
  proposals: [{ resourceRef, title: "Old played movie", fileCount: 1, bytes: 1024, lastReportedPlayAt: "2024-01-01T00:00:00Z", targetRootFolderIds: ["cold-root"], handoff: { policy: `/library/root-move-policy?resourceRef=${encodeURIComponent(resourceRef)}`, preview: "/library/root-move-preview", review: "/library/root-move-review", apply: "/library/root-move-apply" } }],
  targets: [{ id: "cold-root", label: "Cold archive" }], examined: 1, skipped: { noColdTarget: 0, incompleteFiles: 0, currentFileUnknown: 0, playbackUnknownOrRecent: 0, torrentOrOwnershipUnknown: 0 }, nextCursor: null, incomplete: false,
  evidence: { oldestPlayDays: 365, maximumObservationAgeHours: 48, movementRequiresFreshReview: true, activeTorrentObjectsExcluded: true },
};
