import { describe, expect, it } from "vitest";
import {
  buildRootMoveApplyPayload,
  isRootMoveReviewCurrent,
  movableRootMoveRows,
  rootMoveOperations,
  rootMovePreviewPath,
  rootMoveReviewPath,
  type RootMovePreview,
  type RootMoveReview,
} from "./root-move-actions.js";

const row = {
  fileAssetId: "file-1",
  currentPath: "/media/movies/Old/old.mkv",
  proposedPath: "/media/archive/New (2026)/New (2026).mkv",
  status: "ready" as const,
  warnings: [],
  companionsTruncated: false,
};
const preview: RootMovePreview = {
  resourceRef: "movie:m1",
  previewOnly: true,
  totalFiles: 3,
  truncated: false,
  targetRoot: { id: "root-b", label: "Archive", path: "/media/archive" },
  rows: [
    row,
    { ...row, fileAssetId: "file-2", status: "needs_review", warnings: ["occupied"] },
    { ...row, fileAssetId: "file-3", companionsTruncated: true },
  ],
};
const review: RootMoveReview = {
  resourceRef: "movie:m1",
  fileAssetId: "file-1",
  targetRootFolderId: "root-b",
  token: "a".repeat(64),
  row,
  files: [
    {
      sourcePath: row.currentPath,
      targetPath: row.proposedPath,
      sha256: "b".repeat(64),
      sizeBytes: 3,
    },
  ],
};

describe("root move actions", () => {
  it("encodes preview and review paths", () => {
    expect(rootMovePreviewPath("movie:m 1", "root/b")).toBe(
      "/library/root-move-preview?resourceRef=movie%3Am%201&targetRootFolderId=root%2Fb"
    );
    expect(rootMoveReviewPath("movie:m1", "root-b", "file 1")).toContain("&fileAssetId=file%201");
  });

  it("offers only complete ready rows and none from a truncated preview", () => {
    expect(movableRootMoveRows(preview).map((candidate) => candidate.fileAssetId)).toEqual([
      "file-1",
    ]);
    expect(movableRootMoveRows({ ...preview, truncated: true })).toEqual([]);
    expect(movableRootMoveRows(null)).toEqual([]);
  });

  it("accepts a review only for the same target root and previewed paths", () => {
    expect(isRootMoveReviewCurrent(review, "movie:m1", "root-b", row)).toBe(true);
    expect(isRootMoveReviewCurrent(review, "movie:m1", "root-c", row)).toBe(false);
    expect(
      isRootMoveReviewCurrent(
        { ...review, row: { ...row, proposedPath: "/media/other.mkv" } },
        "movie:m1",
        "root-b",
        row
      )
    ).toBe(false);
  });

  it("builds an exact apply payload and filters root-move operations", () => {
    expect(buildRootMoveApplyPayload("movie:m1", "root-b", [review])).toEqual({
      resourceRef: "movie:m1",
      targetRootFolderId: "root-b",
      files: [{ fileAssetId: "file-1", token: "a".repeat(64) }],
    });
    const base = {
      planId: "rename-x",
      fileAssetId: "file-1",
      status: "completed" as const,
      error: null,
      files: [],
      createdAt: "",
      updatedAt: "",
    };
    expect(
      rootMoveOperations([
        base,
        {
          ...base,
          rootMove: { targetRootFolderId: "root-b", targetRootPath: "/a" },
        },
      ])
    ).toHaveLength(1);
  });
});
