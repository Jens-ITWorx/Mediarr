import type { AuthorFormatReview } from "@mediarr/contracts/requests/book-author-formats";
import { describe, expect, it } from "vitest";
import { bookAuthorReviewPath, claimAuthorFormatFlow, isBookAuthorAck, parseBookAuthorReview, settleAuthorFormatFlow } from "./book-author-formats.js";
const author = "11111111-1111-4111-8111-111111111111", work = "22222222-2222-4222-8222-222222222222";
const before: AuthorFormatReview["works"][number]["before"][number] = { id: "kept-target", format: "epub", editionId: "edition-a", qualityProfileId: "kept-profile", requirement: "required", monitored: true };
const review = (): AuthorFormatReview => ({ scope: "current-registered-author-works", author: { id: author, name: "Author", monitored: true }, formats: ["epub", "pdf"], revision: "a".repeat(64), readAt: "2026-11-07T00:00:00.000Z", limits: { previewPageSize: 50, transactionMs: 20000 }, counts: { works: 1, changedWorks: 1, addedTargets: 1, updatedTargets: 0, removedTargets: 0, unchangedTargets: 1 }, works: [{ id: work, title: "Work", monitored: false, before: [before], after: [before, { id: null, format: "pdf", editionId: null, qualityProfileId: null, requirement: "required", monitored: true }], changed: true }], nextAfter: null });
describe("reviewed author format boundary", () => {
  it("accepts exact current-author counts with retained profile/pin and a new any-edition target", () => {
    expect(parseBookAuthorReview(review(), author, ["pdf", "epub"])?.counts.changedWorks).toBe(1);
    expect(parseBookAuthorReview({ ...review(), author: { ...review().author, id: work } }, author, ["epub", "pdf"])).toBeNull();
    expect(parseBookAuthorReview(review(), author, ["mobi"])).toBeNull();
  });
  it("rejects silently changed preserved profiles/pins, omitted duplicate edition goals and invented counts", () => {
    for (const change of [{ qualityProfileId: null }, { editionId: null }, { id: "different" }]) {
      const value = review(); value.works[0]!.after[0] = { ...value.works[0]!.after[0]!, ...change };
      expect(parseBookAuthorReview(value, author, ["epub", "pdf"])).toBeNull();
    }
    const counts = review(); counts.counts.changedWorks = 0; expect(parseBookAuthorReview(counts, author, ["epub", "pdf"])).toBeNull();
    const omitted = review(); omitted.works = []; expect(parseBookAuthorReview(omitted, author, ["epub", "pdf"])).toBeNull();
  });
  it("binds every acknowledgement count and revision to the exact review", () => {
    const value = parseBookAuthorReview(review(), author, ["epub", "pdf"])!;
    const ack = { scope: value.scope, authorId: author, reviewedRevision: value.revision, counts: value.counts };
    expect(isBookAuthorAck(ack, value)).toBe(true);
    expect(isBookAuthorAck({ ...ack, reviewedRevision: "b".repeat(64) }, value)).toBe(false);
    expect(isBookAuthorAck({ ...ack, counts: { ...value.counts, addedTargets: 2 } }, value)).toBe(false);
  });
  it("builds a bounded server review rather than per-work mutation URLs", () => {
    const url = new URL(bookAuthorReviewPath(author, ["pdf", "epub"], { after: work, expectedRevision: "a".repeat(64) }), "https://example.invalid");
    expect(url.pathname).toBe(`/books/authors/${author}/formats/review`); expect(url.searchParams.get("formats")).toBe("epub,pdf"); expect(url.searchParams.get("after")).toBe(work);
  });
  it("claims synchronously, retains the operation across remount, and never resurrects purged/replaced scope data", () => {
    const evidence = parseBookAuthorReview(review(), author, ["epub", "pdf"])!;
    const pending = claimAuthorFormatFlow(null, "operation-a", evidence)!;
    expect(claimAuthorFormatFlow(pending, "operation-b", evidence)).toBeNull();
    const issued = settleAuthorFormatFlow(pending, "operation-a", "issued")!;
    expect(settleAuthorFormatFlow(issued, "operation-a", "uncertain")?.stage).toBe("uncertain");
    expect(settleAuthorFormatFlow(issued, "operation-a", "saved")?.counts).toEqual(evidence.counts);
    expect(settleAuthorFormatFlow(undefined, "operation-a", "saved")).toBeUndefined();
    expect(settleAuthorFormatFlow(issued, "operation-b", "saved")).toBe(issued);
  });

});
