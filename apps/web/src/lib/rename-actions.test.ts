import { describe, expect, it } from "vitest";
import {
  buildRenameApplyPayload,
  canRunRenameMutation,
  canReviewRenameRow,
  canOfferRenameResume,
  canCancelRenameOperation,
  canRecoverRenameOperation,
  canResumeRenameOperation,
  isPendingRenameOperation,
  isRenameReviewCurrent,
  isOriginalRenamePlanReviewable,
  renameOperationsPath,
  renameReviewPath,
  parseMusicRenameQueued,
} from "./rename-actions.js";

interface Review {
  resourceRef: string;
  fileAssetId: string;
  token: string;
  files: { sourcePath: string; targetPath: string; sha256: string; sizeBytes: number }[];
  row: {
    fileAssetId: string;
    status: "ready" | "unchanged" | "needs_review";
    currentPath: string;
    proposedPath: string | null;
  };
}

const review: Review = {
  resourceRef: "movie:movie-1",
  fileAssetId: "asset-1",
  token: "opaque-review-token",
  files: [
    {
      sourcePath: "/library/old/movie.mkv",
      targetPath: "/library/new/movie.mkv",
      sha256: "a".repeat(64),
      sizeBytes: 100,
    },
    {
      sourcePath: "/library/old/movie.en.srt",
      targetPath: "/library/new/movie.en.srt",
      sha256: "b".repeat(64),
      sizeBytes: 20,
    },
  ],
  row: {
    fileAssetId: "asset-1",
    status: "ready",
    currentPath: "/library/old/movie.mkv",
    proposedPath: "/library/new/movie.mkv",
  },
};

describe("rename action contracts", () => {
  it("requires exact Music queue acknowledgement and never treats queued as completed", () => {
    const planId = `rename-${"a".repeat(64)}`;
    const ack = { planId, jobId: "00000000-0000-4000-8000-000000000001" };
    expect(parseMusicRenameQueued(ack, planId)).toEqual(ack);
    for (const value of [
      null,
      {},
      { ...ack, planId: "other" },
      { ...ack, jobId: "bad" },
      { ...ack, status: "completed" },
    ])
      expect(() => parseMusicRenameQueued(value, planId)).toThrow(/reload/);
  });
  it("never offers physical resume for Music but retains video resume and metadata recovery", () => {
    expect(canOfferRenameResume("needs_review", review.files, "album:album-1")).toBe(false);
    expect(canOfferRenameResume("needs_review", review.files, "movie:movie-1")).toBe(true);
    expect(canRecoverRenameOperation("metadata_pending")).toBe(true);
    expect(canCancelRenameOperation("needs_review")).toBe(true);
  });

  it("Music review accepts only one exact same-directory file with a bounded receipt", () => {
    const music = {
      ...review,
      resourceRef: "album:album-1",
      token: "a".repeat(64),
      files: [
        { ...review.files[0]!, sourcePath: "/music/old.flac", targetPath: "/music/new.flac" },
      ],
      row: { ...review.row, currentPath: "/music/old.flac", proposedPath: "/music/new.flac" },
    };
    const valid = (value: Review) =>
      isRenameReviewCurrent(value, music.resourceRef, music.fileAssetId, value.row);
    expect(valid(music)).toBe(true);
    expect(valid({ ...music, files: [...music.files, review.files[1]!] })).toBe(false);
    expect(valid({ ...music, token: "not-a-review" })).toBe(false);
    expect(valid({ ...music, files: [{ ...music.files[0]!, sha256: "bad" }] })).toBe(false);
    expect(
      valid({ ...music, files: [{ ...music.files[0]!, sizeBytes: Number.MAX_SAFE_INTEGER + 1 }] })
    ).toBe(false);
    expect(
      valid({
        ...music,
        row: { ...music.row, proposedPath: "/other/new.flac" },
        files: [{ ...music.files[0]!, targetPath: "/other/new.flac" }],
      })
    ).toBe(false);
  });
  it("allows review only for ready rows with complete preview sets", () => {
    expect(canReviewRenameRow(false, { status: "ready" })).toBe(true);
    expect(canReviewRenameRow(true, { status: "ready" })).toBe(false);
    expect(canReviewRenameRow(false, { status: "ready", companionsTruncated: true })).toBe(false);
    expect(canReviewRenameRow(false, { status: "needs_review" })).toBe(false);
  });

  it("requires a complete, bounded original plan before resume confirmation", () => {
    expect(isOriginalRenamePlanReviewable(review.files)).toBe(true);
    expect(isOriginalRenamePlanReviewable([])).toBe(false);
    const oversizedFiles = Array.from({ length: 102 }, (_, index) => ({
      ...review.files[0]!,
      sourcePath: `/library/source-${index}.mkv`,
      targetPath: `/library/target-${index}.mkv`,
    }));
    expect(isOriginalRenamePlanReviewable(oversizedFiles)).toBe(false);
    expect(
      isOriginalRenamePlanReviewable([
        review.files[0]!,
        { ...review.files[1]!, targetPath: review.files[0]!.targetPath },
      ])
    ).toBe(false);
  });

  it("encodes review and operation scope in read-only endpoints", () => {
    expect(renameReviewPath("series:a/b", "asset 1")).toBe(
      "/library/rename-review?resourceRef=series%3Aa%2Fb&fileAssetId=asset%201"
    );
    expect(renameOperationsPath("series:a/b")).toBe(
      "/library/rename-operations?resourceRef=series%3Aa%2Fb"
    );
  });

  it("fails closed unless role, Observe state, and destructive runtime mode are verified", () => {
    expect(canRunRenameMutation("admin", false, { mode: "normal", allowsDestructive: true })).toBe(
      true
    );
    expect(canRunRenameMutation("admin", false, { mode: "safe", allowsDestructive: false })).toBe(
      false
    );
    expect(canRunRenameMutation("admin", true, { mode: "normal", allowsDestructive: true })).toBe(
      false
    );
    expect(canRunRenameMutation("user", false, { mode: "normal", allowsDestructive: true })).toBe(
      false
    );
    expect(canRunRenameMutation("admin", false, { mode: "unknown", allowsDestructive: true })).toBe(
      false
    );
    expect(canRunRenameMutation("admin", false, undefined)).toBe(false);
  });

  it("builds Apply Rename from the reviewed scope and token, never client paths", () => {
    expect(buildRenameApplyPayload(review)).toEqual({
      resourceRef: "movie:movie-1",
      fileAssetId: "asset-1",
      token: "opaque-review-token",
    });
  });

  it("offers recovery only for metadata-pending and cancellation only before effects", () => {
    expect(canRecoverRenameOperation("metadata_pending")).toBe(true);
    expect(canRecoverRenameOperation("planned")).toBe(false);
    expect(canRecoverRenameOperation("executing")).toBe(false);
    expect(canRecoverRenameOperation("needs_review")).toBe(false);
    expect(canRecoverRenameOperation("completed")).toBe(false);
    expect(canRecoverRenameOperation("cancelled")).toBe(false);

    expect(canCancelRenameOperation("planned")).toBe(true);
    expect(canCancelRenameOperation("needs_review")).toBe(true);
    expect(canCancelRenameOperation("executing")).toBe(false);
    expect(canCancelRenameOperation("metadata_pending")).toBe(false);
    expect(canCancelRenameOperation("completed")).toBe(false);
    expect(canCancelRenameOperation("cancelled")).toBe(false);

    expect(canResumeRenameOperation("needs_review")).toBe(true);
    expect(canResumeRenameOperation("metadata_pending")).toBe(false);
    expect(canResumeRenameOperation("planned")).toBe(false);
    expect(canOfferRenameResume("needs_review", review.files)).toBe(true);
    expect(canOfferRenameResume("planned", review.files)).toBe(false);
    expect(canOfferRenameResume("needs_review", [])).toBe(false);
    expect(canOfferRenameResume("needs_review", Array(102).fill(review.files[0]!))).toBe(false);

    expect(isPendingRenameOperation("planned")).toBe(true);
    expect(isPendingRenameOperation("executing")).toBe(true);
    expect(isPendingRenameOperation("metadata_pending")).toBe(true);
    expect(isPendingRenameOperation("completed")).toBe(false);
  });

  it("accepts a review only for the current ready row and exact paths", () => {
    expect(isRenameReviewCurrent(review, "movie:movie-1", "asset-1", review.row)).toBe(true);
    expect(isRenameReviewCurrent(review, "movie:other", "asset-1", review.row)).toBe(false);
    expect(isRenameReviewCurrent(review, "movie:movie-1", "asset-2", review.row)).toBe(false);
    expect(
      isRenameReviewCurrent(review, "movie:movie-1", "asset-1", {
        ...review.row,
        proposedPath: "/library/changed/movie.mkv",
      })
    ).toBe(false);
    expect(
      isRenameReviewCurrent(review, "movie:movie-1", "asset-1", {
        ...review.row,
        status: "needs_review",
      })
    ).toBe(false);
  });

  it("rejects a review whose file set omits the primary row or duplicates destinations", () => {
    expect(
      isRenameReviewCurrent(
        { ...review, files: [review.files[1]!] },
        "movie:movie-1",
        "asset-1",
        review.row
      )
    ).toBe(false);
    expect(
      isRenameReviewCurrent(
        {
          ...review,
          files: [
            review.files[0]!,
            { ...review.files[1]!, targetPath: review.files[0]!.targetPath },
          ],
        },
        "movie:movie-1",
        "asset-1",
        review.row
      )
    ).toBe(false);
  });
});
