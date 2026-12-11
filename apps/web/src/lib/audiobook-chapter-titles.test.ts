import { expect, it } from "vitest";
import { isChapterTitleSave, readChapterTitleProposal } from "./audiobook-chapter-titles.js";
const edition = "11111111-2222-4333-8444-555555555555", representation = "22222222-2222-4333-8444-555555555555", token = "33333333-2222-4333-8444-555555555555", now = Date.parse("2026-11-16T11:00:00Z");
const proposal = { editionId: edition, representationId: representation, expectedRevision: "a".repeat(64), status: "ready", previewToken: token, expiresAt: new Date(now + 600_000).toISOString(), changes: [{ idx: 0, from: "Track 01", title: "The opening", partNumber: 1, discNumber: null }], reasonCodes: [] };
it("binds a complete proposal to selected edition/representation and a fresh one-shot review", () => {
  expect(readChapterTitleProposal(proposal, edition, representation, now)?.status).toBe("ready");
  expect(readChapterTitleProposal(proposal, edition, token, now)).toBeNull();
  expect(readChapterTitleProposal(proposal, edition, representation, now + 600_000)).toBeNull();
  expect(readChapterTitleProposal({ ...proposal, reasonCodes: ["timeline-does-not-match"] }, edition, representation, now)).toBeNull();
  expect(readChapterTitleProposal({ ...proposal, changes: [...proposal.changes, ...proposal.changes] }, edition, representation, now)).toBeNull();
});
it("keeps unsupported or absent source metadata non-authorizing instead of promising reanalysis fixes", () => {
  const blocked = { ...proposal, status: "needs_review", previewToken: null, expiresAt: null, reasonCodes: ["source-chapter-titles-unavailable"] };
  expect(readChapterTitleProposal(blocked, edition, representation, now)?.status).toBe("needs_review");
  expect(readChapterTitleProposal({ ...blocked, previewToken: token }, edition, representation, now)).toBeNull();
  expect(readChapterTitleProposal({ ...blocked, status: "current", changes: [], reasonCodes: [] }, edition, representation, now)?.status).toBe("current");
});
it("accepts only the reviewed title changes with preserved timeline and manual locks", () => {
  const parsed = readChapterTitleProposal(proposal, edition, representation, now)!;
  const baseline = [{ idx: 0, title: "Track 01", startSeconds: 0, endSeconds: 10 }, { idx: 1, title: "Epilogue", startSeconds: 10, endSeconds: 20 }];
  const saved = { editionId: edition, revision: "b".repeat(64), locked: true, chapters: [{ ...baseline[0], title: "The opening", locked: true }, { ...baseline[1], locked: false }] };
  expect(isChapterTitleSave(saved, parsed, baseline)).toBe(true);
  expect(isChapterTitleSave({ ...saved, chapters: [{ ...saved.chapters[0], startSeconds: 1 }, saved.chapters[1]] }, parsed, baseline)).toBe(false);
  expect(isChapterTitleSave({ ...saved, chapters: [{ ...saved.chapters[0], locked: false }, saved.chapters[1]] }, parsed, baseline)).toBe(false);
  expect(isChapterTitleSave({ ...saved, chapters: [saved.chapters[0], { ...saved.chapters[1], title: "Unreviewed change" }] }, parsed, baseline)).toBe(false);
});
