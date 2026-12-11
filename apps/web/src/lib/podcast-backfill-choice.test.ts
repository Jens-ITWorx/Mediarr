import { describe, expect, it } from "vitest";
import { backfillEstimateLine, backfillRequestBody } from "./podcast-backfill-choice.js";

describe("OM080 podcast backfill choices", () => {
  it("describes count and declared size honestly", () => {
    expect(backfillEstimateLine({ episodes: 0, knownBytes: 0, unknownSize: 0 })).toBe("Nothing left to fetch");
    expect(backfillEstimateLine({ episodes: 1, knownBytes: 0, unknownSize: 1 })).toBe("1 episode · size not stated by the feed");
    const line = backfillEstimateLine({ episodes: 8, knownBytes: 80_000_000, unknownSize: 2 });
    expect(line.startsWith("8 episodes · about ")).toBe(true);
    expect(line.endsWith(" · 2 without a stated size")).toBe(true);
  });
  it("maps each choice to the existing backfill request", () => {
    const estimate = {
      latest10: { episodes: 1, knownBytes: 0, unknownSize: 0 },
      thisYear: { episodes: 1, knownBytes: 0, unknownSize: 0, since: "2026-01-01" },
      all: { episodes: 1, knownBytes: 0, unknownSize: 0 },
      alreadyDownloaded: 0,
    };
    expect(backfillRequestBody("latest10", estimate)).toEqual({ newest: 10 });
    expect(backfillRequestBody("thisYear", estimate)).toEqual({ since: "2026-01-01" });
    expect(backfillRequestBody("all", estimate)).toEqual({});
  });
});
