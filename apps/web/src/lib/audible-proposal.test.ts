import { expect, it } from "vitest";
import { audibleSelectionPayload, isAudibleSave, readAudibleProposal, validAudibleAsin } from "./audible-proposal.js";
const editionId = "11111111-2222-4333-8444-555555555555", representationId = "22222222-2222-4333-8444-555555555555", asin = "B012345678", now = Date.parse("2026-11-16T12:00:00Z");
const baseline = [{ idx: 0, title: "Track 01", startSeconds: 0, endSeconds: 60 }];
function proposal() { return { editionId, representationId, asin, status: "ready", previewToken: editionId, expiresAt: "2026-11-16T12:10:00Z", proposed: { title: "Provider title", subtitle: null, narrator: "Exact credit, unsplit", coverAvailable: true, coverUrl: `/api/v1/artwork/search/${editionId}`, chapters: [{ title: "Real chapter", startSeconds: 0, endSeconds: 60 }] }, chapterChanges: [{ idx: 0, from: "Track 01", title: "Real chapter", partNumber: 1, discNumber: null }], narratorChanged: true, coverChanged: true, coverLocked: true, reasonCodes: [], chapterReasonCodes: [], expectedChapterRevision: "a".repeat(64), expectedIdentityRevision: "b".repeat(64) }; }
it("binds returned exact ASIN, current edition, representation and chapter timeline", () => {
  expect(validAudibleAsin(asin)).toBe(true); expect(validAudibleAsin("B01234567x")).toBe(false);
  expect(readAudibleProposal(proposal(), editionId, representationId, asin, baseline, now)).not.toBeNull();
  expect(readAudibleProposal(proposal(), editionId, representationId, "B999999999", baseline, now)).toBeNull();
  expect(readAudibleProposal(proposal(), editionId, editionId, asin, baseline, now)).toBeNull();
  expect(readAudibleProposal(proposal(), editionId, representationId, asin, [{ ...baseline[0]!, endSeconds: 61 }], now)).toBeNull();
});
it("rejects direct provider covers, expired previews and forged current chapter titles", () => {
  const remote = proposal(); remote.proposed.coverUrl = "https://m.media-amazon.com/images/I/test.jpg";
  expect(readAudibleProposal(remote, editionId, representationId, asin, baseline, now)).toBeNull();
  expect(readAudibleProposal(proposal(), editionId, representationId, asin, baseline, now + 600_000)).toBeNull();
  expect(readAudibleProposal(proposal(), editionId, representationId, asin, [{ ...baseline[0]!, title: "Manual title" }], now)).toBeNull();
});
it("keeps unbound identity proposals read-only even when provider facts are available", () => {
  const unbound = { ...proposal(), status: "needs_review", reasonCodes: ["exact-edition-asin-required"], previewToken: null, expiresAt: null };
  const review = readAudibleProposal(unbound, editionId, representationId, asin, baseline, now)!; expect(review.status).toBe("needs_review"); expect(audibleSelectionPayload(review, { narrator: true, chapters: false, cover: false, replaceLockedCover: false })).toBeNull();
});
it("requires explicit changed-field selection and separate permission for locked-cover replacement", () => {
  const review = readAudibleProposal(proposal(), editionId, representationId, asin, baseline, now)!;
  expect(audibleSelectionPayload(review, { narrator: false, chapters: false, cover: false, replaceLockedCover: false })).toBeNull();
  expect(audibleSelectionPayload(review, { narrator: false, chapters: false, cover: true, replaceLockedCover: false })).toBeNull();
  expect(audibleSelectionPayload(review, { narrator: false, chapters: false, cover: true, replaceLockedCover: true })).toEqual({ applyNarrator: false, applyChapterTitles: false, applyCover: true, replaceLockedCover: true });
});
it("accepts only the selected-field acknowledgement and current-edition authenticated cover URL", () => {
  const selected = { applyNarrator: true, applyChapterTitles: false, applyCover: false, replaceLockedCover: false };
  expect(isAudibleSave({ editionId, narratorApplied: true, chapterTitlesApplied: false, coverApplied: false, coverUrl: null }, editionId, selected)).toBe(true);
  expect(isAudibleSave({ editionId, narratorApplied: true, chapterTitlesApplied: true, coverApplied: false, coverUrl: null }, editionId, selected)).toBe(false);
  const cover = { ...selected, applyCover: true, replaceLockedCover: true };
  expect(isAudibleSave({ editionId, narratorApplied: true, chapterTitlesApplied: false, coverApplied: true, coverUrl: `/api/v1/artwork/poster/${editionId}?v=${"a".repeat(64)}` }, editionId, cover)).toBe(true);
  expect(isAudibleSave({ editionId, narratorApplied: true, chapterTitlesApplied: false, coverApplied: true, coverUrl: "https://remote.example" }, editionId, cover)).toBe(false);
});

it("allows independent narrator review when chapter evidence is unavailable", () => { const input = { ...proposal(), chapterChanges: [], chapterReasonCodes: ["exact-provider-timeline-unavailable"], proposed: { ...proposal().proposed, chapters: null } }; const review = readAudibleProposal(input, editionId, representationId, asin, baseline, now)!; expect(review.status).toBe("ready"); expect(audibleSelectionPayload(review, { narrator: true, chapters: false, cover: false, replaceLockedCover: false })?.applyNarrator).toBe(true); expect(audibleSelectionPayload(review, { narrator: false, chapters: true, cover: false, replaceLockedCover: false })).toBeNull(); });
