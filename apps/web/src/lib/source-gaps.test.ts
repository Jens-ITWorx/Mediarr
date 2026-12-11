import { describe, expect, it } from "vitest";
import { entriesWithoutSource, needsCoverage, readCoverage } from "./source-gaps.js";

const entry = (domain: string, title: string, over: Record<string, unknown> = {}) => ({ domain, title, hasFile: false, monitored: true, ...over });

describe("SN019 coming soon without a source", () => {
  it("flags followed titles whose domain no enabled indexer covers", () => {
    const coverage = readCoverage({ domains: { movie: 2, series: 1, comic: 0, audiobook: 0 } });
    const gaps = entriesWithoutSource(
      [entry("comic", "Saga #70"), entry("movie", "Dune"), entry("audiobook", "Book", { hasFile: true }), entry("comic", "X", { monitored: false }), entry("podcast", "Pod")],
      coverage
    );
    expect(gaps).toEqual([{ domain: "comic", entries: [entry("comic", "Saga #70")] }]);
  });
  it("flags nothing when coverage is unknown", () => {
    expect(entriesWithoutSource([entry("comic", "Saga")], null)).toEqual([]);
    expect(entriesWithoutSource([entry("comic", "Saga")], readCoverage({ domains: {} }))).toEqual([]);
    expect(readCoverage({})).toBeNull();
  });
  it("reads coverage only when an entry depends on an indexer", () => {
    expect(needsCoverage([entry("podcast", "Pod")])).toBe(false);
    expect(needsCoverage([entry("movie", "Dune", { hasFile: true })])).toBe(false);
    expect(needsCoverage([entry("episode", "S01E01")])).toBe(true);
  });
});
