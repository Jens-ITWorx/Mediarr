import { describe, expect, it } from "vitest";
import { readSeriesTmdbAliasReceipt } from "./series-tmdb-alias.js";

const receipt = {
  seriesId: "s1", currentTmdbId: "335211", proposedTmdbId: "1234", tvdbId: "72860",
  localTitle: "Tom and Jerry", localYear: 1940, providerTitle: "Tom and Jerry", providerYear: 1940,
  seasonDifferences: [{ season: 1, local: 3, provider: 2, localBeyondProviderCount: 1 }],
  fileLinkCount: 2, linkedOutsideProviderCount: 0, strayEpisodeCount: 0, queuedJobCount: 0, canApply: true, blockedReason: null,
  evidenceRevision: "a".repeat(64),
};

describe("readSeriesTmdbAliasReceipt", () => {
  it("accepts a well-formed receipt for the same series", () => {
    expect(readSeriesTmdbAliasReceipt(receipt, "s1")).toEqual(receipt);
  });
  it("refuses another series, an unchanged id, or an inconsistent apply flag", () => {
    expect(readSeriesTmdbAliasReceipt(receipt, "s2")).toBeNull();
    expect(readSeriesTmdbAliasReceipt({ ...receipt, proposedTmdbId: "335211" }, "s1")).toBeNull();
    expect(readSeriesTmdbAliasReceipt({ ...receipt, canApply: false }, "s1")).toBeNull();
    expect(readSeriesTmdbAliasReceipt({ ...receipt, evidenceRevision: "x" }, "s1")).toBeNull();
    expect(readSeriesTmdbAliasReceipt({ ...receipt, seasonDifferences: [{ season: -1 }] }, "s1")).toBeNull();
  });
});
