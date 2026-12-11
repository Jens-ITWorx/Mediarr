import { describe, expect, it } from "vitest";
import { confidenceBlocks, confidenceLevel } from "./confidence-level.js";

describe("confidence level", () => {
  it("reads a confidence as high, medium or low with a block count", () => {
    expect(confidenceLevel(0.92)).toBe("high");
    expect(confidenceLevel(0.85)).toBe("high");
    expect(confidenceLevel(0.7)).toBe("medium");
    expect(confidenceLevel(0.2)).toBe("low");
    expect(confidenceLevel(Number.NaN)).toBe("low");
    expect(confidenceBlocks("high")).toBe(3);
    expect(confidenceBlocks("low")).toBe(1);
  });
});
