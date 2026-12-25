import { describe, expect, it } from "vitest";
import {
  seriesImportEpisodeLabel,
  seriesImportFoldersPath,
  seriesImportHeldGroups,
  seriesImportJobActive,
  seriesImportOutcomeKey,
  seriesImportReasonKey,
  seriesImportSuggestPath,
  type SeriesImportPreviewFile,
} from "./series-import.js";

const file = (over: Partial<SeriesImportPreviewFile>): SeriesImportPreviewFile => ({
  relativePath: "Season 01/x.mkv",
  season: 1,
  episode: 1,
  status: "held",
  reason: null,
  detail: null,
  ...over,
});

describe("series import helpers", () => {
  it("asks for the folder's own guess until the operator searches", () => {
    expect(seriesImportFoldersPath("library:series")).toBe(
      "/recovery/video/series-import/folders?rootId=library%3Aseries"
    );
    expect(seriesImportSuggestPath("library:series", "Friends (1994)", null)).toBe(
      "/recovery/video/series-import/suggest?rootId=library%3Aseries&folder=Friends+%281994%29"
    );
    expect(seriesImportSuggestPath("r", "f", { q: "Friends", year: "1994" })).toContain(
      "q=Friends&year=1994"
    );
    expect(seriesImportSuggestPath("r", "f", { q: "Friends", year: "94" })).not.toContain("year=");
  });

  it("knows when a job is still working", () => {
    expect(seriesImportJobActive(undefined)).toBe(true);
    expect(seriesImportJobActive({ status: "queued" })).toBe(true);
    expect(seriesImportJobActive({ status: "running" })).toBe(true);
    expect(seriesImportJobActive({ status: "succeeded" })).toBe(false);
    expect(seriesImportJobActive({ status: "failed" })).toBe(false);
  });

  it("labels episodes and explains held-back files", () => {
    expect(seriesImportEpisodeLabel({ season: 1, episode: 2 })).toBe("S01E02");
    expect(seriesImportEpisodeLabel({ season: null, episode: 2 })).toBeNull();
    expect(seriesImportReasonKey("multi-episode")).toBe("seriesImport.reason.multiEpisode");
    expect(seriesImportReasonKey("something-new")).toBe("seriesImport.reason.cannotRegister");
    expect(seriesImportOutcomeKey("changed")).toBe("seriesImport.outcome.changed");
  });

  it("groups held-back files by reason, most frequent first", () => {
    const groups = seriesImportHeldGroups({
      files: [
        file({ status: "ready" }),
        file({ reason: "multi-episode" }),
        file({ reason: "no-episode-number" }),
        file({ reason: "no-episode-number" }),
        file({ status: "registered" }),
      ],
    });
    expect(groups.map((group) => [group.reason, group.files.length])).toEqual([
      ["no-episode-number", 2],
      ["multi-episode", 1],
    ]);
  });
});
