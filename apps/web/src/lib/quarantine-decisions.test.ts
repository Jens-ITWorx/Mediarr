import { describe, expect, it } from "vitest";
import { quarantineDecisionView } from "./quarantine-decisions.js";

describe("OP122 quarantine decisions", () => {
  it("names the decision and offers no lock while it can be taken back", () => {
    expect(quarantineDecisionView({ decision: "released", reopenable: true })).toEqual({ decision: "Released", locked: null });
  });
  it("says why an imported download's decision stands", () => {
    expect(quarantineDecisionView({ decision: "discarded", reopenable: false })).toEqual({
      decision: "Rejected",
      locked: "Already imported; this decision stands",
    });
  });
});
