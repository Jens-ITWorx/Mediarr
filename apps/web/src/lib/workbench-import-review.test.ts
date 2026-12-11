import { describe, expect, it } from "vitest";
import { importReviewItem, type ImportReviewEvidence } from "./workbench-import-review.js";

const candidate: ImportReviewEvidence = {
  filePath: "/downloads/Movie.mkv",
  domain: "movie",
  targetPath: "/library/Movie/Movie.mkv",
  strategy: "move",
  sizeBytes: 1200,
  confidence: 0.9,
  status: "matched",
  ownership: { classification: "unowned", torrentOwned: false, owners: [] },
  representationTarget: null,
};

describe("Workbench import review evidence", () => {
  it("builds plan input only from a confident match with explicit ownership and measured size", () => {
    expect(importReviewItem(candidate)).toMatchObject({
      preserveSource: false,
      ownershipExpectation: "unowned:0",
      sizeBytes: 1200,
    });
    expect(importReviewItem({ ...candidate, ownership: null })).toBeNull();
    expect(
      importReviewItem({
        ...candidate,
        ownership: { classification: "", torrentOwned: false, owners: [] },
      })
    ).toBeNull();
    expect(
      importReviewItem({
        ...candidate,
        ownership: {
          classification: "unknown",
          torrentOwned: false,
          owners: null as unknown as unknown[],
        },
      })
    ).toBeNull();
    expect(importReviewItem({ ...candidate, confidence: 0.2 })).toBeNull();
    expect(importReviewItem({ ...candidate, sizeBytes: 0 })).toBeNull();
    expect(importReviewItem({ ...candidate, targetPath: null })).toBeNull();
  });

  it("uses the explicit selected target without inferring target occupancy", () => {
    expect(importReviewItem(candidate, "/library/Chosen/Chosen.mkv")?.targetPath).toBe(
      "/library/Chosen/Chosen.mkv"
    );
  });
});
