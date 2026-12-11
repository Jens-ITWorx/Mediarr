import { describe, expect, it } from "vitest";
import {
  REAPPLY_MODES,
  chunk,
  describeSeasonPass,
  hasMassEditChange,
  massEditBody,
  summarizeMassEdit,
  summarizeSeasonPassReview,
} from "./library-mass-edit.js";

describe("library mass edit helpers (ledger #269 G4/G5/G7)", () => {
  it("offers the Sonarr modes plus keep", () => {
    expect(REAPPLY_MODES().map(([mode]) => mode)).toEqual([
      "all",
      "future",
      "missing",
      "existing",
      "recent",
      "pilot",
      "firstSeason",
      "lastSeason",
      "none",
      "keep",
    ]);
  });

  it("batches selections within the server bound", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 50)).toEqual([]);
  });

  it("summarizes a season pass review and sends only changing series", () => {
    const summary = summarizeSeasonPassReview([
      { ok: true, seriesId: "a", toMonitor: 2, toUnmonitor: 1, unmonitoredWithFiles: 1, seasonChanges: [], revision: "r1", reviewToken: "t1" },
      { ok: true, seriesId: "b", toMonitor: 0, toUnmonitor: 0, seasonChanges: [], revision: "r2", reviewToken: "t2" },
      { ok: false, seriesId: "c", code: "NOT_FOUND", message: "series not found" },
    ]);
    expect(summary).toMatchObject({ series: 2, changing: 1, toMonitor: 2, toUnmonitor: 1 });
    expect(summary.applyItems).toEqual([{ seriesId: "a", expectedRevision: "r1", reviewToken: "t1" }]);
    expect(summary.failed.map((f) => f.seriesId)).toEqual(["c"]);
    expect(describeSeasonPass(summary)).toBe(
      "1 of 2 series change: 2 episode(s) monitored and 1 unmonitored (1 of them have files, which stay on disk)."
    );
  });

  it("builds the mass edit body and summarizes per-item results", () => {
    expect(hasMassEditChange({})).toBe(false);
    expect(hasMassEditChange({ tags: { add: [], remove: [] } })).toBe(false);
    expect(massEditBody("movie", ["m"], { seriesType: "anime", tags: { add: [3], remove: [] } }, true)).toEqual({
      kind: "movie",
      ids: ["m"],
      dryRun: true,
      tags: { add: [3], remove: [] },
    });
    expect(massEditBody("series", ["s"], { seriesType: "daily" }, false, { s: "r".repeat(64) })).toEqual({
      kind: "series",
      ids: ["s"],
      dryRun: false,
      expectedRevisions: { s: "r".repeat(64) },
      seriesType: "daily",
    });
    expect(
      summarizeMassEdit([
        { id: "1", ok: true, tags: "changed", revision: "a" },
        { id: "2", ok: true, tags: "unchanged" },
        { id: "3", ok: false, code: "CONFLICT", message: "changed" },
      ])
    ).toMatchObject({ succeeded: 2, changed: 1, unchanged: 1, failed: [{ id: "3" }], revisions: { "1": "a" } });
  });
});
