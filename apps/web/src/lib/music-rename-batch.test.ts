import { describe, expect, it } from "vitest";
import {
  musicRenameBatchApplyPayload,
  musicRenameBatchReviewPath,
  parseMusicRenameBatchAck,
  parseMusicRenameBatchReview,
} from "./music-rename-batch.js";

const album = "10000000-0000-4000-8000-000000000001";
const file = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000003";
const job = "10000000-0000-4000-8000-000000000004";
const ref = `album:${album}`;
const row = {
  fileAssetId: file,
  currentPath: "/music/old.flac",
  proposedPath: "/music/1-01 - Track.flac",
  status: "ready" as const,
};
const review = {
  resourceRef: ref,
  token: "a".repeat(64),
  rows: [
    {
      fileAssetId: file,
      token: "b".repeat(64),
      currentPath: row.currentPath,
      proposedPath: row.proposedPath,
      sizeBytes: 20,
      sha256: "c".repeat(64),
    },
  ],
};
const ack = {
  resourceRef: ref,
  token: review.token,
  status: "queued" as const,
  operations: [{ fileAssetId: file, planId: `rename-${review.rows[0]!.token}`, jobId: job }],
};
describe("Music rename batch response binding", () => {
  it("binds the complete organization membership revision in review, apply and acknowledgement", () => {
    const revision = "d".repeat(64);
    const organized = { ...review, mode: "organize" as const, organizationRevision: revision };
    expect(parseMusicRenameBatchReview(organized, ref, [row], "organize", revision)).toEqual(
      organized
    );
    expect(() =>
      parseMusicRenameBatchReview(organized, ref, [row], "organize", "e".repeat(64))
    ).toThrow();
    expect(() => parseMusicRenameBatchReview(organized, ref, [row], "organize")).toThrow();
    expect(musicRenameBatchApplyPayload(organized).organizationRevision).toBe(revision);
    expect(
      new URL(
        musicRenameBatchReviewPath(ref, [file], "organize", revision),
        "https://fixture.invalid"
      ).searchParams.get("organizationRevision")
    ).toBe(revision);
    expect(
      parseMusicRenameBatchAck(
        { ...ack, mode: "organize", organizationRevision: revision },
        organized
      ).organizationRevision
    ).toBe(revision);
    expect(() => parseMusicRenameBatchAck({ ...ack, mode: "organize" }, organized)).toThrow();
  });
  it("binds organization mode in review, apply and acknowledgement", () => {
    const organized = { ...review, mode: "organize" as const };
    expect(parseMusicRenameBatchReview(organized, ref, [row], "organize")).toEqual(organized);
    expect(() => parseMusicRenameBatchReview(organized, ref, [row])).toThrow();
    expect(() => parseMusicRenameBatchReview(review, ref, [row], "organize")).toThrow();
    expect(musicRenameBatchApplyPayload(organized).mode).toBe("organize");
    expect(
      new URL(
        musicRenameBatchReviewPath(ref, [file], "organize"),
        "https://fixture.invalid"
      ).searchParams.get("mode")
    ).toBe("organize");
    expect(parseMusicRenameBatchAck({ ...ack, mode: "organize" }, organized).mode).toBe("organize");
    expect(() => parseMusicRenameBatchAck(ack, organized)).toThrow();
    expect(() => parseMusicRenameBatchAck({ ...ack, mode: "organize" }, review)).toThrow();
  });
  it("binds the exact review to visible selected paths", () => {
    expect(parseMusicRenameBatchReview(review, ref, [row])).toEqual(review);
    expect(musicRenameBatchApplyPayload(review)).toEqual({
      resourceRef: ref,
      token: review.token,
      items: [{ fileAssetId: file, token: review.rows[0]!.token }],
    });
    expect(
      new URL(
        musicRenameBatchReviewPath(ref, [other, file]),
        "https://fixture.invalid"
      ).searchParams.get("fileAssetIds")
    ).toBe(`${file},${other}`);
  });
  for (const changed of [
    { ...row, fileAssetId: other },
    { ...row, currentPath: "/music/changed.flac" },
    { ...row, proposedPath: "/music/changed.flac" },
    { ...row, status: "needs_review" as const },
  ])
    it(`refuses stale selected ${JSON.stringify(changed)}`, () =>
      expect(() => parseMusicRenameBatchReview(review, ref, [changed])).toThrow());
  it("refuses missing, foreign and duplicate selections", () => {
    expect(() => parseMusicRenameBatchReview(review, `album:${other}`, [row])).toThrow();
    expect(() => parseMusicRenameBatchReview(review, ref, [])).toThrow();
    expect(() => parseMusicRenameBatchReview(review, ref, [row, row])).toThrow();
    expect(() =>
      parseMusicRenameBatchReview({ ...review, rows: [review.rows[0], review.rows[0]] }, ref, [
        row,
        row,
      ])
    ).toThrow();
  });
  it("accepts only exact job receipts", () => {
    expect(parseMusicRenameBatchAck(ack, review)).toEqual(ack);
    for (const changed of [
      { ...ack, resourceRef: `album:${other}` },
      { ...ack, token: "d".repeat(64) },
      { ...ack, operations: [] },
      { ...ack, operations: [{ ...ack.operations[0], fileAssetId: other }] },
      { ...ack, operations: [{ ...ack.operations[0], planId: `rename-${"d".repeat(64)}` }] },
    ])
      expect(() => parseMusicRenameBatchAck(changed, review)).toThrow();
  });
});
