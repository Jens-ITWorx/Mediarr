import { describe, expect, it } from "vitest";
import { countOutside, histogram, newlyOutside, percentile } from "./quality-size-histogram.js";

const summary = { files: 5, gib: [2, 4, 6, 8, 40], mibPerMinute: [30, 60, 90], withoutDuration: 2, sampled: false };

describe("ST033 size histogram", () => {
  it("bins values over the slider range and keeps outliers in the last bin", () => {
    expect(histogram([0, 1, 9.9, 10, 250], 10, 2)).toEqual([2, 3]);
    expect(histogram([], 10, 3)).toEqual([0, 0, 0]);
  });
  it("reads percentiles from sorted values", () => {
    expect(percentile(summary.gib, 0.5)).toBe(6);
    expect(percentile([], 0.5)).toBeNull();
  });
});

describe("ST034 files outside a range", () => {
  it("counts below and above, per unit", () => {
    expect(countOutside(summary, "GiB", 3, 10)).toEqual({ below: 1, above: 1, estimated: false });
    expect(countOutside(summary, "MiB/min", null, 50)).toEqual({ below: 0, above: 2, estimated: false });
  });
  it("scales a sample up to the real number of files", () => {
    expect(countOutside({ ...summary, files: 50, sampled: true }, "GiB", null, 10)).toEqual({ below: 0, above: 10, estimated: true });
  });
  it("reports only files that newly fall outside compared with the saved range", () => {
    const saved = { unit: "GiB" as const, min: null, max: 50 };
    expect(newlyOutside(summary, "GiB", saved, { min: null, max: 50 })).toBeNull();
    expect(newlyOutside(summary, "GiB", saved, { min: 3, max: 7 })).toEqual({ below: 1, above: 2, estimated: false });
    expect(newlyOutside(summary, "GiB", { unit: "GiB", min: null, max: 7 }, { min: null, max: 30 })).toBeNull();
  });
});
