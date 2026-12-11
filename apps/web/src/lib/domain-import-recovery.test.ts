import { describe, expect, it } from "vitest";
import {
  domainImportListPath,
  domainImportRequest,
  parseDomainImportAcknowledgement,
  parseDomainImportDetail,
  parseDomainImportPage,
  resolvesUnknownDomainImport,
} from "./domain-import-recovery.js";

const planId = "11111111-1111-4111-8111-111111111111",
  entityId = "22222222-2222-4222-8222-222222222222";
const review = {
  version: 1 as const,
  planId,
  domain: "podcast" as const,
  entityId,
  subjectTitle: "Synthetic episode",
  status: "needs_review" as const,
  journalStatus: "completed",
  originJobId: entityId,
  originStatus: "cancelled",
  recoveryAttempt: null,
  reviewRevision: "a".repeat(64),
  canRequest: true,
  reason: null,
};
describe("original domain import recovery protocol", () => {
  it("settles a lost acknowledgement only through a new canonical attempt or completed attachment", () => {
    const attempt = {
      reviewId: entityId,
      jobId: planId,
      status: "failed" as const,
      requestedAt: "2026-11-17T00:00:00Z",
      finishedAt: "2026-11-17T00:01:00Z",
    };
    const terminal = { ...review, recoveryAttempt: attempt, reviewRevision: "b".repeat(64) };
    expect(parseDomainImportDetail(terminal, planId)).toEqual(terminal);
    expect(resolvesUnknownDomainImport(terminal, null)).toBe(true);
    expect(resolvesUnknownDomainImport(terminal, attempt.reviewId)).toBe(false);
    expect(resolvesUnknownDomainImport({ ...review, reviewRevision: "c".repeat(64) }, null)).toBe(
      false
    );
    expect(domainImportRequest(terminal, terminal)).toEqual({
      expectedRevision: terminal.reviewRevision,
    });
    for (const status of ["queued", "running", "paused", null] as const) {
      const blocked = {
        ...terminal,
        canRequest: false,
        reason:
          status === null ? ("recovery_job_unknown" as const) : ("recovery_job_active" as const),
        recoveryAttempt: { ...attempt, status, finishedAt: null },
      };
      const parsed = parseDomainImportDetail(blocked, planId);
      expect(parsed).not.toBeNull();
      if (!parsed) throw new Error("Expected canonical recovery attempt");
      expect(domainImportRequest(parsed, parsed)).toBeNull();
      expect(
        parseDomainImportDetail({ ...blocked, canRequest: true, reason: null }, planId)
      ).toBeNull();
      expect(resolvesUnknownDomainImport(parsed, null)).toBe(status !== null);
    }
  });
  it("keeps journal completion separate from pending domain completion and binds only the original revision", () => {
    expect(parseDomainImportDetail(review, planId)).toEqual(review);
    expect(domainImportRequest(review, review)).toEqual({
      expectedRevision: review.reviewRevision,
    });
    for (const changed of [
      { ...review, subjectTitle: "Changed" },
      { ...review, reviewRevision: "b".repeat(64) },
      { ...review, entityId: planId },
    ])
      expect(domainImportRequest(review, changed)).toBeNull();
    expect(parseDomainImportDetail(review, entityId)).toBeNull();
  });
  it.each([
    { status: "completed", reason: "already_completed" },
    { originStatus: "running", reason: "original_job_active" },
    { journalStatus: "invalidated", reason: "original_plan_invalidated" },
  ])("never grants recovery for a server refusal %j", (held) => {
    const value = { ...review, ...held, canRequest: false };
    const parsed = parseDomainImportDetail(value, planId);
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("Expected valid read-only refusal");
    expect(domainImportRequest(parsed, parsed)).toBeNull();
    expect(parseDomainImportDetail({ ...value, canRequest: true }, planId)).toBeNull();
  });
  it("accepts only a bounded unique list and preserves opaque cursor encoding", () => {
    const item = {
      planId,
      domain: review.domain,
      entityId,
      status: review.status,
      journalStatus: null,
      originStatus: null,
      createdAt: "2026-11-17T00:00:00Z",
    };
    expect(parseDomainImportPage({ items: [item], nextCursor: "opaque+/=" })?.items).toEqual([
      item,
    ]);
    expect(domainImportListPath("opaque+/=")).toBe(
      "/import-completions?limit=20&cursor=opaque%2B%2F%3D"
    );
    expect(parseDomainImportPage({ items: [item, item], nextCursor: null })).toBeNull();
    expect(
      parseDomainImportPage({ items: Array.from({ length: 51 }, () => item), nextCursor: null })
    ).toBeNull();
  });
  it("accepts only the exact original plan acknowledgement, never an invented replacement plan", () => {
    const ack = { accepted: true, planId, jobId: entityId };
    expect(parseDomainImportAcknowledgement(ack, planId)).toEqual(ack);
    expect(parseDomainImportAcknowledgement(ack, entityId)).toBeNull();
    expect(parseDomainImportAcknowledgement({ ...ack, jobId: "unknown" }, planId)).toBeNull();
    expect(parseDomainImportAcknowledgement({ ...ack, newPlanId: entityId }, planId)).toBeNull();
  });
});
