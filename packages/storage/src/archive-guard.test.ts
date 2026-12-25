import { describe, expect, it } from "vitest";
import {
  DEFAULT_UNPACK_BUDGET,
  normalizeArchiveEntryPath,
  planArchiveExtraction,
  type ArchiveEntryDescriptor,
  type UnpackBudget,
} from "./archive-guard.js";

const file = (
  path: string,
  uncompressedSize = 1_000,
  compressedSize: number | null = 500
): ArchiveEntryDescriptor => ({
  path,
  uncompressedSize,
  compressedSize,
});
const budget = (patch: Partial<UnpackBudget> = {}): UnpackBudget => ({
  ...DEFAULT_UNPACK_BUDGET,
  ...patch,
});

describe("archive entry path safety", () => {
  it("normalizes separator styles without trusting the host platform", () => {
    expect(normalizeArchiveEntryPath("Season 01\\.//Episode 01.mkv")).toEqual({
      ok: true,
      path: "Season 01/Episode 01.mkv",
      segments: ["Season 01", "Episode 01.mkv"],
    });
  });

  it.each([
    ["", "PATH_EMPTY"],
    ["./", "PATH_EMPTY"],
    ["show\0.mkv", "PATH_NUL"],
    ["/etc/passwd", "PATH_ABSOLUTE"],
    ["\\windows\\system32", "PATH_ABSOLUTE"],
    ["C:\\media\\movie.mkv", "PATH_DRIVE"],
    ["\\\\server\\share\\movie.mkv", "PATH_UNC"],
    ["media/../../escape.mkv", "PATH_TRAVERSAL"],
    ["movie.mkv:payload", "PATH_UNSAFE_WINDOWS_NAME"],
    ["movie?.mkv", "PATH_UNSAFE_WINDOWS_NAME"],
    ["NUL.txt", "PATH_UNSAFE_WINDOWS_NAME"],
    ["folder. /movie.mkv", "PATH_UNSAFE_WINDOWS_NAME"],
  ])("rejects %j as %s", (raw, code) => {
    const result = normalizeArchiveEntryPath(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejection.code).toBe(code);
  });
});

describe("archive extraction budget", () => {
  it("approves a complete plan and accounts bytes before extraction", () => {
    const result = planArchiveExtraction([
      { path: "Season/", uncompressedSize: 0, compressedSize: 0, kind: "directory" },
      file("Season/E01.mkv", 4_000, 2_000),
      file("Season/E02.mkv", 6_000, 3_000),
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.plan.totalUncompressedBytes).toBe(10_000);
  });

  it.each([
    ["entries", [file("a"), file("b")], budget({ maxEntries: 1 }), "BUDGET_MAX_ENTRIES", undefined],
    [
      "entry bytes",
      [file("a", 11, 11)],
      budget({ maxEntryUncompressedBytes: 10 }),
      "BUDGET_ENTRY_BYTES",
      undefined,
    ],
    [
      "total bytes",
      [file("a", 6, 6), file("b", 6, 6)],
      budget({ maxTotalUncompressedBytes: 10 }),
      "BUDGET_TOTAL_BYTES",
      undefined,
    ],
    [
      "ratio",
      [file("a", 1_000, 1)],
      budget({ compressionRatioFloorBytes: 1, maxCompressionRatio: 100 }),
      "BUDGET_COMPRESSION_RATIO",
      undefined,
    ],
    ["depth", [file("a")], budget({ maxRecursionDepth: 1 }), "BUDGET_RECURSION_DEPTH", 2],
  ] as const)("rejects the %s budget", (_label, entries, limits, code, depth) => {
    const result = planArchiveExtraction(entries, limits, depth ?? 0);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rejection.code).toBe(code);
  });

  it("rejects symlinks and case-insensitive overwrite collisions", () => {
    const link = planArchiveExtraction([
      { path: "link", uncompressedSize: 0, compressedSize: 0, kind: "symlink" },
    ]);
    expect(link.ok).toBe(false);
    if (!link.ok) expect(link.rejection.code).toBe("ENTRY_KIND_UNSUPPORTED");

    const collision = planArchiveExtraction([file("Movie.mkv"), file("movie.mkv")]);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.rejection.code).toBe("PATH_COLLISION");

    for (const entries of [
      [file("folder"), file("folder/movie.mkv")],
      [file("folder/movie.mkv"), file("folder")],
      [file("a/\u039f\u03a3"), file("A\\\u03bf\u03c2\\disk\\page.png")],
      [file("a/\u0130/a/b/c"), file("A/i\u0307")],
    ]) {
      const prefix = planArchiveExtraction(entries);
      expect(prefix.ok).toBe(false);
      if (!prefix.ok) expect(prefix.rejection.code).toBe("PATH_COLLISION");
    }
  });

  it("rejects invalid sizes and is deterministic", () => {
    const invalid = planArchiveExtraction([file("a", Number.POSITIVE_INFINITY, 1)]);
    expect(invalid.ok).toBe(false);
    const entries = [file("a", 6, 6), file("b", 6, 6)];
    const limits = budget({ maxTotalUncompressedBytes: 10 });
    expect(planArchiveExtraction(entries, limits)).toEqual(planArchiveExtraction(entries, limits));
    expect(planArchiveExtraction([file("solid-rar-entry", 1_000_000, null)])).toMatchObject({
      ok: true,
    });
  });
});
