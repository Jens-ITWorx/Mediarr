import { describe, expect, it } from "vitest";
import {
  bookImportRecoveryAccess,
  bookImportRecoveryContext,
  bookImportRecoveryRequest,
  createBookImportRecoveryReview,
  isBookImportRecoveryJobActive,
  parseBookImportRecovery,
  parseBookImportRecoveryAcknowledgement,
} from "./book-import-recovery.js";

const workId = "71000000-0000-4000-8000-000000000001";
const editionId = "71000000-0000-4000-8000-000000000002";
const authorId = "71000000-0000-4000-8000-000000000003";
const actorId = "71000000-0000-4000-8000-000000000004";
const planId = "71000000-0000-4000-8000-000000000005";
const jobId = "71000000-0000-4000-8000-000000000006";
const revision = "a".repeat(64);
const row = {
  planId,
  format: "epub",
  status: "pending",
  journalStatus: "completed",
  targetRelativePath: "Author/Title.epub",
  createdAt: "2026-10-15T12:00:00.000Z",
  completedAt: null,
  fileAssetId: null,
  reviewRevision: revision,
  recoveryAllowed: true,
  reason: null,
  job: null,
};
const page = { workIdentityId: workId, editionId, imports: [row], truncated: false };
const edition = {
  id: editionId,
  kind: "ebook",
  isbn: "9780306406157",
  language: "en",
  editionName: null,
};
const detail = {
  work: {
    identityId: workId,
    title: "Title",
    authorIdentityId: authorId,
    firstPublishedYear: null,
    seriesName: null,
    seriesPosition: null,
    editions: [edition],
  },
  author: { identityId: authorId, name: "Author" },
};
const access = {
  workId,
  editionId,
  detail,
  detailReady: true,
  session: { user: { id: actorId, role: "admin" } },
  sessionReady: true,
  observe: { observe: false },
  observeReady: true,
};
const parsed = () => parseBookImportRecovery(page, workId, editionId)!;
const review = () => createBookImportRecoveryReview(parsed(), planId)!;
const ack = {
  accepted: true,
  workIdentityId: workId,
  editionId,
  planId,
  reviewRevision: revision,
  jobId,
  status: "queued",
};

describe("Book retained-import recovery client boundary", () => {
  it("accepts exactly the bounded scoped inspection, including read-only rows", () => {
    expect(parsed()).toEqual(page);
    const unavailable = {
      ...row,
      status: "review_required",
      format: null,
      recoveryAllowed: false,
      reviewRevision: null,
      journalStatus: null,
      targetRelativePath: null,
      createdAt: null,
    };
    expect(
      parseBookImportRecovery({ ...page, imports: [unavailable] }, workId, editionId)
    ).not.toBeNull();
    for (const value of [
      { ...page, workIdentityId: editionId },
      { ...page, editionId: workId },
      { ...page, extra: true },
      { ...page, imports: [row, row] },
      {
        ...page,
        imports: Array.from({ length: 51 }, (_, i) => ({
          ...row,
          planId: `71000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        })),
      },
      { ...page, imports: [{ ...row, extra: true }] },
      { ...page, imports: [{ ...row, reviewRevision: "bad" }] },
      { ...page, imports: [{ ...row, format: "cbz" }] },
      { ...page, imports: [{ ...row, format: null }] },
      { ...page, imports: [{ ...row, job: { id: jobId, status: "unknown" } }] },
    ])
      expect(parseBookImportRecovery(value, workId, editionId)).toBeNull();
  });

  it("rejects host paths, traversal and unbounded display fields", () => {
    for (const targetRelativePath of [
      "/data/Title.epub",
      "C:/Books/Title.epub",
      "C:\\Books\\Title.epub",
      "../Title.epub",
      "Author/../Title.epub",
      "Author//Title.epub",
      "./Title.epub",
      "bad\u0000.epub",
      "x".repeat(4097),
    ])
      expect(
        parseBookImportRecovery(
          { ...page, imports: [{ ...row, targetRelativePath }] },
          workId,
          editionId
        )
      ).toBeNull();
    expect(
      parseBookImportRecovery(
        { ...page, imports: [{ ...row, reason: "x".repeat(2001) }] },
        workId,
        editionId
      )
    ).toBeNull();
  });

  it("admits inspection separately from administrator/Observe recovery authority", () => {
    expect(bookImportRecoveryAccess(access)).toMatchObject({
      inspect: true,
      recover: true,
      actor: actorId,
    });
    expect(bookImportRecoveryAccess({ ...access, observe: { observe: true } })).toMatchObject({
      inspect: true,
      recover: false,
    });
    expect(
      bookImportRecoveryAccess({ ...access, session: { user: { id: actorId, role: "viewer" } } })
    ).toMatchObject({ inspect: true, recover: false });
    for (const change of [
      { sessionReady: false },
      { detailReady: false },
      { detail: null },
      { editionId: workId },
      { session: { user: { id: "bad", role: "admin" } } },
    ])
      expect(bookImportRecoveryAccess({ ...access, ...change })).toMatchObject({
        inspect: false,
        recover: false,
      });
    expect(bookImportRecoveryAccess({ ...access, observeReady: false })).toMatchObject({
      inspect: true,
      recover: false,
    });
  });

  it("binds exact current Edition membership and descriptive context without serializing assets", () => {
    const context = bookImportRecoveryContext(detail, workId, editionId);
    expect(context).not.toBeNull();
    expect(
      bookImportRecoveryContext(
        { ...detail, work: { ...detail.work, editions: [edition, edition] } },
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      bookImportRecoveryContext(
        { ...detail, work: { ...detail.work, editions: [{ ...edition, kind: "audiobook" }] } },
        workId,
        editionId
      )
    ).toBeNull();
    expect(
      bookImportRecoveryContext(
        { ...detail, work: { ...detail.work, title: "Changed" } },
        workId,
        editionId
      )
    ).not.toBe(context);
    expect(
      bookImportRecoveryContext(
        { ...detail, work: { ...detail.work, editions: [{ ...edition, isbn: "0306406152" }] } },
        workId,
        editionId
      )
    ).not.toBe(context);
    expect(
      bookImportRecoveryContext(
        {
          ...detail,
          work: { ...detail.work, editions: [{ ...edition, assets: [{ path: "private" }] }] },
        },
        workId,
        editionId
      )
    ).toBe(context);
  });

  it("offers no mutation review for completed, legacy, blocked or active-job rows", () => {
    for (const change of [
      { status: "completed", fileAssetId: jobId },
      { status: "review_required" },
      { reviewRevision: null },
      { recoveryAllowed: false },
      { journalStatus: "failed" },
      { targetRelativePath: null },
      { job: { id: jobId, status: "queued" } },
      { job: { id: jobId, status: "running" } },
      { job: { id: jobId, status: "paused" } },
    ]) {
      const current = parseBookImportRecovery(
        { ...page, imports: [{ ...row, ...change }] },
        workId,
        editionId
      )!;
      expect(createBookImportRecoveryReview(current, planId)).toBeNull();
    }
  });

  it("requires the exact fresh review and sends only its expected revision", () => {
    expect(bookImportRecoveryRequest(review(), parsed())).toEqual({ expectedRevision: revision });
    for (const change of [
      { reviewRevision: "b".repeat(64) },
      { recoveryAllowed: false },
      { job: { id: jobId, status: "queued" } },
      { targetRelativePath: "Author/Other.epub" },
    ]) {
      const current = parseBookImportRecovery(
        { ...page, imports: [{ ...row, ...change }] },
        workId,
        editionId
      )!;
      expect(bookImportRecoveryRequest(review(), current)).toBeNull();
    }
    expect(bookImportRecoveryRequest({ ...review(), editionId: workId }, parsed())).toBeNull();
    expect(
      bookImportRecoveryRequest({ ...review(), overridePath: "elsewhere" }, parsed())
    ).toBeNull();
  });

  it("accepts only a strict exact-scope/revision queued-job ACK, never fulfillment success", () => {
    expect(parseBookImportRecoveryAcknowledgement(ack, review())).toEqual(ack);
    expect(
      parseBookImportRecoveryAcknowledgement({ ...ack, status: "reused" }, review())
    ).not.toBeNull();
    for (const change of [
      { accepted: false },
      { editionId: workId },
      { workIdentityId: editionId },
      { planId: editionId },
      { reviewRevision: "b".repeat(64) },
      { jobId: "invalid" },
      { status: "completed" },
      { extra: true },
    ])
      expect(parseBookImportRecoveryAcknowledgement({ ...ack, ...change }, review())).toBeNull();
  });

  it("polls only an explicitly known queued/running job", () => {
    for (const status of ["queued", "running"])
      expect(isBookImportRecoveryJobActive({ id: jobId, status })).toBe(true);
    for (const value of [
      null,
      { id: jobId, status: "paused" },
      { id: jobId, status: "failed" },
      { id: jobId, status: "succeeded" },
      { id: "bad", status: "running" },
    ])
      expect(isBookImportRecoveryJobActive(value)).toBe(false);
  });
});
