import { describe, expect, it } from "vitest";
import { bucketLabel, familyBuckets, growthColumns, readStorageInsights, yieldShare } from "./storage-insights.js";

const valid = {
  version: 1,
  generatedAt: "2026-11-10T00:00:00.000Z",
  playEvidence: true,
  largestUnwatched: [{ kind: "movie", id: "m1", title: "A", bytes: 10, watch: "unwatched", href: "/movies/m1" }],
  yields: [{ domain: "movie", files: 2, bytes: 20, playedFiles: 1, playedBytes: 10, unplayedBytes: 10, unknownBytes: 0 }],
  growth: { months: ["2026-10", "2026-11"], rows: [] },
  quality: [],
  hardlinks: { linkedFiles: 0, savedBytes: 0, copies: [], copiesWastedBytes: 0, unmeasuredFiles: 0 },
};

describe("storage insights (FE006/FE052/FE059/FE060/FE118)", () => {
  it("accepts the server shape and refuses unexpected ones", () => {
    expect(readStorageInsights(valid).largestUnwatched).toHaveLength(1);
    expect(() => readStorageInsights({ ...valid, version: 2 })).toThrow();
    expect(() => readStorageInsights({ ...valid, largestUnwatched: [{ title: "x", bytes: 1, href: "https://evil" }] })).toThrow();
    expect(() => readStorageInsights(null)).toThrow();
  });

  it("never reports a yield for files no media server knows", () => {
    expect(yieldShare({ files: 3, playedFiles: 0, unknownBytes: 30, bytes: 30 })).toBeNull();
    expect(yieldShare({ files: 4, playedFiles: 3, unknownBytes: 0, bytes: 40 })).toBe(0.75);
  });

  it("stacks monthly growth with the biggest domain first and empty months kept", () => {
    const result = growthColumns({
      months: ["2026-09", "2026-10", "2026-11"],
      rows: [
        { month: "2026-09", domain: "music", bytes: 5 },
        { month: "2026-11", domain: "movie", bytes: 30 },
        { month: "2026-09", domain: "movie", bytes: 10 },
      ],
    });
    expect(result.domains).toEqual(["movie", "music"]);
    expect(result.columns.map((column) => column.total)).toEqual([15, 0, 30]);
    expect(result.max).toBe(30);
    expect(result.yearTotal).toBe(45);
  });

  it("orders quality buckets best first with their share", () => {
    const rows = familyBuckets(
      {
        domain: "movie",
        files: 4,
        analysed: 3,
        buckets: [
          { family: "resolution", label: "unknown", files: 1, bytes: 1 },
          { family: "resolution", label: "1080p", files: 2, bytes: 2 },
          { family: "resolution", label: "2160p", files: 1, bytes: 9 },
          { family: "codec", label: "hevc", files: 4, bytes: 12 },
        ],
      },
      "resolution"
    );
    expect(rows.map((row) => row.label)).toEqual(["2160p", "1080p", "unknown"]);
    expect(rows[1]!.share).toBe(0.5);
    expect(bucketLabel("hdr", "dv")).toBe("Dolby Vision");
    expect(bucketLabel("codec", "hevc")).toBe("HEVC (H.265)");
  });
});
