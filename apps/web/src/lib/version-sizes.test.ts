import { describe, expect, it } from "vitest";
import { versionSizes } from "./version-sizes.js";

describe("FS066 space per version", () => {
  const files = [
    { path: "/m/Dune 2160p.mkv", size_bytes: 60 },
    { path: "/m/Dune 1080p.mkv", size_bytes: 12 },
    { path: "/m/old.mkv", size_bytes: 99, missing_since: "2026-01-01" },
  ];
  it("sizes each version by its exact file and totals the present files", () => {
    const result = versionSizes(
      [
        { slot: "uhd", filePath: "/m/Dune 2160p.mkv" },
        { slot: "hd", filePath: "/m/Dune 1080p.mkv" },
        { slot: "mobile", filePath: null },
        { slot: "gone", filePath: "/m/old.mkv" },
      ],
      files
    );
    expect([...result.bySlot.entries()]).toEqual([
      ["uhd", 60],
      ["hd", 12],
      ["mobile", null],
      ["gone", null],
    ]);
    expect(result.totalBytes).toBe(72);
  });
  it("has no total when a present size is unknown or nothing is present", () => {
    expect(versionSizes([], [{ path: "/a", size_bytes: null }]).totalBytes).toBeNull();
    expect(versionSizes([], []).totalBytes).toBeNull();
  });
});
