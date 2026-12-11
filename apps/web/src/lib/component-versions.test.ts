import { describe, expect, it } from "vitest";
import { readComponentVersions } from "./component-versions.js";

describe("component versions (ST113)", () => {
  it("keeps known components and nulls anything unknown", () => {
    expect(
      readComponentVersions({
        components: [
          { key: "yt-dlp", name: "yt-dlp", version: "2026.10.01", source: "updated", date: "2026-11-01T00:00:00Z" },
          { key: "indexer-definitions", count: 12, date: null },
          { key: "tdarr", name: "Tdarr", version: 3, source: "weird" },
          { key: "other", version: "1" },
        ],
      })
    ).toEqual([
      { key: "yt-dlp", name: "yt-dlp", version: "2026.10.01", source: "updated", count: null, date: "2026-11-01T00:00:00Z" },
      { key: "indexer-definitions", name: null, version: null, source: null, count: 12, date: null },
      { key: "tdarr", name: "Tdarr", version: null, source: null, count: null, date: null },
    ]);
    expect(readComponentVersions({})).toEqual([]);
  });
});
