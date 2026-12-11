import { describe, expect, it } from "vitest";
import { evidenceStrength } from "./match-evidence.js";

describe("OP108 match evidence bars", () => {
  it("turns the analyzer's weight into a bar and a word", () => {
    expect(evidenceStrength(0.6)).toEqual({ strength: "strong", word: "Strong", widthPercent: 100 });
    expect(evidenceStrength(0.3)?.strength).toBe("strong");
    expect(evidenceStrength(0.15)).toEqual({ strength: "medium", word: "Moderate", widthPercent: 60 });
    expect(evidenceStrength(0.1)).toEqual({ strength: "weak", word: "Weak", widthPercent: 30 });
  });

  it("invents no strength for a signal without a weight", () => {
    expect(evidenceStrength(undefined)).toBeNull();
    expect(evidenceStrength(null)).toBeNull();
    expect(evidenceStrength(0)).toBeNull();
    expect(evidenceStrength(Number.NaN)).toBeNull();
  });
});
