import { describe, expect, it } from "vitest";
import { parseRelease } from "./parser.js";
import {
  evaluateSizeLimit,
  validateSizeLimit,
  type DurationFacts,
  type RuntimeFact,
} from "./size-policy.js";
const fact = (minutes: number, identityId = "movie"): RuntimeFact => ({
  minutes,
  identityId,
  sourceProvider: "tmdb",
  sourceId: identityId,
  fetchedAt: "2026-09-09T00:00:00Z",
});
const limit = { unit: "MiB/min" as const, min: 10, preferred: 20, max: 30 };
const evaluate = (title: string, mib: number | null, domain: string, facts?: DurationFacts) =>
  evaluateSizeLimit(
    limit,
    mib === null ? null : mib * 1024 ** 2,
    parseRelease(title),
    domain,
    facts
  );
describe("duration-normalized size policy", () => {
  it("changes acceptance for identical bytes at different known runtimes and includes provenance", () => {
    expect(
      evaluate("Fixture.2026.1080p.WEB-DL", 2000, "movie", { movie: fact(100) })
    ).toMatchObject({
      rejections: [],
      preference: 0,
      evidence: { minutes: 100, rate: 20, runtime: [fact(100)] },
    });
    expect(
      evaluate("Fixture.2026.1080p.WEB-DL", 2000, "movie", { movie: fact(50) }).rejections[0]
    ).toContain("above maximum");
    expect(
      evaluate("Fixture.2026.1080p.WEB-DL", 2000, "movie", { movie: fact(300) }).rejections[0]
    ).toContain("below minimum");
    for (const mib of [1000, 3000])
      expect(evaluate("Fixture.2026", mib, "movie", { movie: fact(100) }).rejections).toEqual([]);
  });
  it("sums candidate episodes and complete season coverage, never just the requested episode", () => {
    const facts: DurationFacts = {
      episodes: [
        { season: 1, episode: 1, runtime: fact(40, "e1") },
        { season: 1, episode: 2, runtime: fact(60, "e2") },
      ],
      seasons: [
        {
          season: 1,
          episodes: [1, 2],
          sourceProvider: "tmdb",
          sourceId: "series/1",
          fetchedAt: "2026-09-09T00:00:00Z",
        },
      ],
    };
    expect(evaluate("Fixture.S01E01.1080p", 2000, "series", facts).rejections[0]).toContain(
      "above maximum"
    );
    expect(evaluate("Fixture.S01E01E02.1080p", 2000, "series", facts)).toMatchObject({
      rejections: [],
      evidence: { minutes: 100, rate: 20 },
    });
    expect(evaluate("Fixture.S01.1080p", 2000, "series", facts)).toMatchObject({
      rejections: [],
      evidence: { minutes: 100, rate: 20 },
    });
    expect(
      evaluate("Fixture.S01.1080p", 2000, "series", { ...facts, seasons: [] }).rejections[0]
    ).toContain("coverage is unknown");
    expect(evaluate("Fixture.S01E01E03.1080p", 2000, "series", facts).rejections[0]).toContain(
      "coverage is unknown"
    );
    expect(
      evaluate("Fixture.Complete.Series.1080p", 2000, "series", facts).rejections[0]
    ).toContain("coverage is unknown");
  });
  it("never estimates absent/invalid runtime or unknown size", () => {
    for (const runtime of [undefined, fact(0), fact(-1), fact(NaN), fact(Infinity)])
      expect(
        evaluate("Fixture.2026", 2000, "movie", runtime ? { movie: runtime } : undefined).rejections
      ).not.toHaveLength(0);
    for (const size of [null, 0, NaN, Infinity])
      expect(
        evaluate("Fixture.2026", size, "movie", { movie: fact(100) }).rejections
      ).not.toHaveLength(0);
  });
  it("rejects mixed units, nonfinite limits and inverted boundaries without converting legacy limits", () => {
    expect(validateSizeLimit({ minGb: 1, maxGb: 4 })).toEqual({ minGb: 1, maxGb: 4 });
    for (const invalid of [
      { unit: "MB/min" },
      { unit: "MiB/min", minGb: 1 },
      { unit: "MiB/min", min: 20, max: 10 },
      { minGb: NaN },
      { maxGb: Infinity },
      { prefGb: -1 },
    ])
      expect(() => validateSizeLimit(invalid)).toThrow();
    expect(evaluateSizeLimit({ minGb: 1 }, null, parseRelease("Fixture"), "movie")).toEqual({
      rejections: [],
      preference: 0,
    });
  });
});
