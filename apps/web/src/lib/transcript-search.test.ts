import { describe, expect, it } from "vitest";
import { canSearchTranscripts, formatMoment, readTranscriptSearch } from "./transcript-search.js";

describe("FE110 transcript search", () => {
  it("reads hits and drops malformed matches", () => {
    const parsed = readTranscriptSearch({
      version: 1,
      query: "racers",
      searched: 3,
      hits: [{ episodeId: "e", showId: "s", showTitle: "Cast", episodeTitle: "Ep", publishedAt: null, matches: [{ startSeconds: 62, text: "racers" }, { text: 1 }], stale: true }],
    });
    expect(parsed.hits[0]!.matches).toHaveLength(1);
    expect(parsed.hits[0]!.stale).toBe(true);
    expect(() => readTranscriptSearch({ version: 1 })).toThrow();
  });

  it("formats moments and gates short queries", () => {
    expect(formatMoment(62)).toBe("1:02");
    expect(formatMoment(3723.5)).toBe("1:02:03");
    expect(canSearchTranscripts(" a ")).toBe(false);
    expect(canSearchTranscripts("ai")).toBe(true);
  });
});
