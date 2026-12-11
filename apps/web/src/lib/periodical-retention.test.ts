import { expect, it } from "vitest";
import { periodicalCreationRetention, periodicalRetentionDraft, periodicalRetentionPayload, readPeriodicalRetention, readPeriodicalRetentionPreview } from "./periodical-retention.js";
const publication = { identityId: "publication", title: "Magazine", retentionKeepLatest: 12, retentionAction: "recycle" as const, archiveRootFolderId: null, retentionRevision: null };
it("keeps the old remove/keep-all choices and never changes an unavailable archive target into removal", () => {
  expect(periodicalRetentionPayload(periodicalRetentionDraft(publication), [])).toEqual({ retentionKeepLatest: 12, retentionAction: "recycle", archiveRootFolderId: null });
  const archive = { mode: "archive" as const, keep: "12", archiveRootFolderId: "missing" };
  expect(periodicalRetentionPayload(archive, [{ id: "registered", label: null }])).toBeNull();
  expect(periodicalRetentionPayload({ ...archive, archiveRootFolderId: "registered" }, [{ id: "registered", label: "Archive" }])?.retentionAction).toBe("archive");
  expect(readPeriodicalRetention({ publication: { ...publication, retentionAction: "unknown" } }, "publication")).toBeNull();
  expect(periodicalRetentionPayload({ ...archive, mode: "keep" }, [])).toEqual({ retentionKeepLatest: null, retentionAction: "recycle", archiveRootFolderId: null });
});
it("requires matching registered count/size preview and keeps unknown bytes unknown", () => {
  const payload = { retentionKeepLatest: 12, retentionAction: "archive" as const, archiveRootFolderId: "registered" };
  const preview = { action: "archive", keepLatest: 12, candidateCount: 2, bytes: null, protectedCount: 1, needsReviewCount: 1, sizeConfidence: "registered", requiresFreshProof: true, rows: [{ issueId: "issue", title: "Old issue" }], incomplete: false };
  expect(readPeriodicalRetentionPreview(preview, payload)?.bytes).toBeNull();
  expect(readPeriodicalRetentionPreview({ ...preview, action: "recycle" }, payload)).toBeNull();
  expect(readPeriodicalRetentionPreview({ ...preview, requiresFreshProof: false }, payload)).toBeNull();
  expect(readPeriodicalRetentionPreview({ ...preview, bytes: -1 }, payload)).toBeNull();
});
it("creates an archive handoff keeping every issue until the separate preview/apply step", () => {
  expect(periodicalCreationRetention("archive", "12")).toEqual({ retentionKeepLatest: null });
  expect(periodicalCreationRetention("archive", "invalid-unused-draft")).toEqual({ retentionKeepLatest: null });
  expect(periodicalCreationRetention("recycle", "12")).toEqual({ retentionKeepLatest: 12 });
  expect(periodicalCreationRetention("recycle", "")).toEqual({});
});
