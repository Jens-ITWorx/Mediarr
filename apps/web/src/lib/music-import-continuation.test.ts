import { describe, expect, it } from "vitest";
import {
  musicContinuationEffect,
  musicContinuationFailure,
  musicContinuationPath,
  musicContinuationPayload,
  parseMusicContinuationAcknowledgement,
  parseMusicContinuationReview,
} from "./music-import-continuation.js";

const transferId = "11111111-1111-4111-8111-111111111111";
const planId = "22222222-2222-4222-8222-222222222222";
const jobId = "33333333-3333-4333-8333-333333333333";
const review = {
  transferId,
  planId,
  revision: "a".repeat(64),
  eligible: true as const,
  trackTitle: "Track",
  fileName: "01 Track.flac",
  sizeBytes: 12345,
  strategy: "move" as const,
  transferState: "needs_review" as const,
};

describe("Music continuation contracts", () => {
  it("parses review and queues only exact confirmed current evidence", () => {
    expect(parseMusicContinuationReview(review, transferId, planId)).toEqual(review);
    expect(musicContinuationPayload(review, { ...review }, true, true)).toEqual({
      expectedRevision: review.revision,
    });
    expect(musicContinuationPath(transferId, planId, "continue")).toBe(
      `/music/transfers/${transferId}/import-fulfillments/${planId}/continue`
    );
  });
  it.each([
    { transferId: "bad" },
    { planId: jobId },
    { revision: "A".repeat(64) },
    { revision: "a".repeat(63) },
    { eligible: false },
    { trackTitle: "x".repeat(4097) },
    { trackTitle: "unsafe\nlabel" },
    { fileName: "../file.flac" },
    { fileName: "C:\\private\\file.flac" },
    { fileName: ".." },
    { fileName: "x".repeat(1025) },
    { sizeBytes: -1 },
    { sizeBytes: 1.5 },
    { sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { strategy: "delete" },
    { transferState: "imported" },
    { payload: "private" },
  ])("rejects malformed review %j", (change) => {
    expect(() =>
      parseMusicContinuationReview({ ...review, ...change }, transferId, planId)
    ).toThrow();
  });
  it("accepts boundary sizes, nullable title and all strategies", () => {
    for (const strategy of ["move", "copy", "hardlink", "reflink"]) {
      expect(
        parseMusicContinuationReview(
          { ...review, strategy, trackTitle: null, sizeBytes: 0 },
          transferId,
          planId
        ).strategy
      ).toBe(strategy);
    }
    expect(
      parseMusicContinuationReview(
        {
          ...review,
          trackTitle: "x".repeat(4096),
          fileName: "x".repeat(1024),
          sizeBytes: Number.MAX_SAFE_INTEGER,
        },
        transferId,
        planId
      ).sizeBytes
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
  it.each([
    { revision: "b".repeat(64) },
    { fileName: "changed.flac" },
    { sizeBytes: 9 },
    { trackTitle: null },
    { strategy: "copy" as const },
  ])("rejects stale DTO even when revision alone has not changed %j", (change) => {
    expect(() => musicContinuationPayload(review, { ...review, ...change }, true, true)).toThrow();
  });
  it("rejects revoked/unconfirmed submission and invalid context", () => {
    expect(() => musicContinuationPayload(review, review, false, true)).toThrow();
    expect(() => musicContinuationPayload(review, review, true, false)).toThrow();
    expect(() => musicContinuationPath("../private", planId, "continue")).toThrow();
  });
  it("accepts only the matching queued acknowledgement", () => {
    const ack = { transferId, planId, jobId, status: "queued" };
    expect(parseMusicContinuationAcknowledgement(ack, review)).toEqual(ack);
    for (const change of [
      { status: "completed" },
      { jobId: "bad" },
      { planId: jobId },
      { transferId: jobId },
      { path: "private" },
    ])
      expect(() => parseMusicContinuationAcknowledgement({ ...ack, ...change }, review)).toThrow();
  });
  it("describes actual move/copy effects and controlled error states", () => {
    expect(musicContinuationEffect("move")).toContain("source file will be removed");
    expect(musicContinuationEffect("copy")).toContain("source file will remain");
    for (const status of [401, 403, 409, 503, undefined])
      expect(musicContinuationFailure(status)).toBeTruthy();
  });
});
