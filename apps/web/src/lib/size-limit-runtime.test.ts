import { describe, expect, it } from "vitest";
import { convertSizeLimit, convertedUnit, roundConverted, sliderValue } from "./size-limit-runtime.js";

describe("ST032 size limit runtime conversion", () => {
  it("turns a per-file GiB limit into MiB per minute for the runtime", () => {
    expect(convertSizeLimit(4.2, "GiB", 120)).toBeCloseTo(35.84, 2);
    expect(roundConverted(convertSizeLimit(4.2, "GiB", 120)!, "MiB/min")).toBe(36);
  });

  it("turns a MiB per minute rate into GiB for the runtime", () => {
    expect(convertSizeLimit(35.84, "MiB/min", 120)).toBeCloseTo(4.2, 2);
    expect(roundConverted(convertSizeLimit(35.84, "MiB/min", 120)!, "GiB")).toBe(4.2);
  });

  it("says nothing when the value or runtime is unknown", () => {
    expect(convertSizeLimit(undefined, "GiB", 120)).toBeNull();
    expect(convertSizeLimit(-1, "GiB", 120)).toBeNull();
    expect(convertSizeLimit(4, "GiB", 0)).toBeNull();
  });

  it("names the other unit and pins slider values to the range", () => {
    expect(convertedUnit("GiB")).toBe("MiB/min");
    expect(convertedUnit("MiB/min")).toBe("GiB");
    expect(sliderValue(250, "GiB")).toBe(100);
    expect(sliderValue(undefined, "MiB/min")).toBe(0);
    expect(roundConverted(3.456, "MiB/min")).toBe(3.5);
  });
});
