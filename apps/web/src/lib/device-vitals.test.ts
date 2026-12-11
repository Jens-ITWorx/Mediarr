import { describe, expect, it } from "vitest";
import { addSample, rateVital, readSamples, routePattern, summarizeVitals, type VitalSample } from "./device-vitals.js";

describe("MA045 device vitals", () => {
  it("folds ids into one route pattern", () => {
    expect(routePattern("/movie/0b6a3f9e-1c2d-4e5f-8a9b-0c1d2e3f4a5b?tab=files")).toBe("/movie/:id");
    expect(routePattern("/series/42")).toBe("/series/:id");
    expect(routePattern("/")).toBe("/");
  });

  it("keeps a bounded history and rejects impossible values", () => {
    let samples: VitalSample[] = [];
    for (let index = 0; index < 40; index++) samples = addSample(samples, { metric: "inp", route: "/", ms: index, at: index });
    expect(samples).toHaveLength(30);
    expect(samples[0]!.ms).toBe(10);
    expect(addSample([], { metric: "lcp", route: "/", ms: -1, at: 0 })).toEqual([]);
    expect(addSample([], { metric: "lcp", route: "/", ms: Number.NaN, at: 0 })).toEqual([]);
  });

  it("summarises p75 per route, slowest first, and rates by Web Vitals thresholds", () => {
    const samples: VitalSample[] = [
      { metric: "lcp", route: "/", ms: 1000, at: 1 },
      { metric: "lcp", route: "/", ms: 2000, at: 2 },
      { metric: "inp", route: "/", ms: 80, at: 3 },
      { metric: "inp", route: "/movies", ms: 600, at: 4 },
    ];
    const summary = summarizeVitals(samples);
    expect(summary[0]).toMatchObject({ route: "/movies", inp: 600, lcp: null });
    expect(summary[1]).toMatchObject({ route: "/", lcp: 2000, inp: 80, samples: 3 });
    expect(rateVital("lcp", 2400)).toBe("good");
    expect(rateVital("inp", 300)).toBe("needs-improvement");
    expect(rateVital("inp", 700)).toBe("poor");
  });

  it("reads only well-formed stored samples", () => {
    const store = { getItem: () => JSON.stringify([{ metric: "lcp", route: "/", ms: 5, at: 1 }, { metric: "cls" }, null]) };
    expect(readSamples(store)).toEqual([{ metric: "lcp", route: "/", ms: 5, at: 1 }]);
    expect(readSamples({ getItem: () => "{bad" })).toEqual([]);
  });
});
