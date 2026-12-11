import { describe, expect, it } from "vitest";
import {
  costPerUnique,
  formatDelay,
  parseCost,
  readAcquisitionInsights,
  readSeriesAirToImport,
  replaceable,
} from "./acquisition-insights.js";

describe("acquisition insights (FE053/FE054)", () => {
  it("reads the server shape and refuses anything else", () => {
    const ok = readAcquisitionInsights({
      version: 1,
      generatedAt: "x",
      windowDays: 365,
      freshWindowDays: 60,
      grabsExamined: 3,
      truncated: false,
      indexers: [{ indexerId: "i", name: "One", imported: 3, unique: 1, unknown: 0, medianAirToImportHours: 4, freshSamples: 2, monthlyCost: null }],
      overallMedianAirToImportHours: 4,
      slowestSeries: [],
    });
    expect(ok.indexers[0]!.name).toBe("One");
    expect(() => readAcquisitionInsights({ version: 1, indexers: [{}], slowestSeries: [], grabsExamined: 0, freshWindowDays: 60 })).toThrow();
    expect(readSeriesAirToImport(null)).toBeNull();
    expect(readSeriesAirToImport({ medianHours: 5, samples: 2, freshWindowDays: 60, perIndexer: [] })?.samples).toBe(2);
  });

  it("formats delays in hours under two days and in days above", () => {
    expect(formatDelay(null)).toMatch(/\S/);
    expect(formatDelay(5.25)).toContain("5.3");
    expect(formatDelay(72)).toContain("3");
  });

  it("computes the cost per unique import over the window", () => {
    expect(costPerUnique({ monthlyCost: 10, unique: 0 }, 365)).toBeNull();
    expect(costPerUnique({ monthlyCost: null, unique: 4 }, 365)).toBeNull();
    expect(costPerUnique({ monthlyCost: 10, unique: 12 }, 365.25)).toBe(10);
  });

  it("calls an indexer replaceable only with enough known comparisons", () => {
    expect(replaceable({ imported: 10, unique: 0, unknown: 1 })).toBe(true);
    expect(replaceable({ imported: 10, unique: 0, unknown: 8 })).toBe(false);
    expect(replaceable({ imported: 3, unique: 0, unknown: 0 })).toBe(false);
    expect(replaceable({ imported: 10, unique: 2, unknown: 0 })).toBe(false);
  });

  it("parses a cost with comma or dot and clears on empty", () => {
    expect(parseCost("4,99")).toEqual({ ok: true, value: 4.99 });
    expect(parseCost("  ")).toEqual({ ok: true, value: null });
    expect(parseCost("-1")).toEqual({ ok: false });
    expect(parseCost("1.234")).toEqual({ ok: false });
  });
});
