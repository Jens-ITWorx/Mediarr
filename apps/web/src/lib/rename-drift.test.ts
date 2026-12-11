import { describe, expect, it } from "vitest";
import { renameDriftSummary } from "./rename-drift.js";

describe("FS031 rename drift summary", () => {
  it("counts drifted and review rows and keeps unchanged files out of the list", () => {
    const summary = renameDriftSummary({
      totalFiles: 3,
      truncated: false,
      rows: [
        { fileAssetId: "a", currentPath: "/m/Old.mkv", proposedPath: "/m/New (2020).mkv", status: "ready" },
        { fileAssetId: "b", currentPath: "/m/Fine.mkv", proposedPath: "/m/Fine.mkv", status: "unchanged" },
        { fileAssetId: "c", currentPath: "C:\\m\\odd.mkv", proposedPath: null, status: "needs_review" },
      ],
    });
    expect(summary).toMatchObject({ total: 3, drifted: 1, review: 1, hiddenRows: 0, truncated: false });
    expect(summary.rows).toEqual([
      { fileAssetId: "a", status: "ready", currentName: "Old.mkv", proposedName: "New (2020).mkv" },
      { fileAssetId: "c", status: "needs_review", currentName: "odd.mkv", proposedName: null },
    ]);
  });
  it("shows the full paths when only the folder differs and bounds the list", () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({
      fileAssetId: String(index),
      currentPath: `/old/${index}.mkv`,
      proposedPath: `/new/${index}.mkv`,
      status: "ready" as const,
    }));
    const summary = renameDriftSummary({ totalFiles: 12, truncated: true, rows });
    expect(summary.rows).toHaveLength(10);
    expect(summary.hiddenRows).toBe(2);
    expect(summary.rows[0]).toMatchObject({ currentName: "/old/0.mkv", proposedName: "/new/0.mkv" });
  });
});
