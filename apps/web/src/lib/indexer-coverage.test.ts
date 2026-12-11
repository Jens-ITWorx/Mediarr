import { describe, expect, it } from "vitest";
import { indexerCoverage } from "./indexer-coverage.js";

describe("ST046 indexer coverage per domain", () => {
  it("counts healthy indexers per domain from their categories", () => {
    const coverage = indexerCoverage([
      { enabled: true, state: "healthy", categories: [2000, 5000] },
      { enabled: true, state: "failed", categories: [2040] },
      { enabled: false, state: "healthy", categories: [7030] },
      { enabled: true, state: "healthy", categories: [3030] },
      { enabled: true, state: "untested", categories: [] },
    ]);
    const by = Object.fromEntries(coverage.map((c) => [c.domain, [c.healthy, c.configured]]));
    expect(by).toEqual({
      movie: [2, 3],
      series: [2, 2],
      music: [1, 1],
      audiobook: [2, 2],
      book: [1, 1],
      comic: [1, 1],
    });
  });
});
