import { describe, expect, it } from "vitest";
import { decisionChain } from "./decision-chain.js";

describe("VI007 decision chain", () => {
  it("draws equal rules, the deciding rule and the rules never needed", () => {
    const chain = decisionChain({
      selection: "automatic",
      secondChoice: { decidedBy: "revision", winnerScore: 2, secondScore: 1 },
    });
    expect(chain.outcome).toBe("decided");
    expect(chain.steps).toEqual([
      { rule: "quality", state: "equal" },
      { rule: "formatScore", state: "equal" },
      { rule: "revision", state: "decisive" },
      { rule: "protocolPreference", state: "unused" },
      { rule: "seeders", state: "unused" },
    ]);
    expect([chain.winnerScore, chain.secondScore]).toEqual([2, 1]);
  });
  it("draws an optional rule when it decided", () => {
    const chain = decisionChain({ selection: "automatic", secondChoice: { decidedBy: "sizePreference", winnerScore: 1, secondScore: 0 } });
    expect(chain.steps.find((step) => step.state === "decisive")?.rule).toBe("sizePreference");
  });
  it("never invents a deciding rule", () => {
    expect(decisionChain({ selection: "manual", secondChoice: { decidedBy: null, winnerScore: 1, secondScore: 3 } }).outcome).toBe("manual");
    expect(decisionChain({ selection: "automatic", secondChoice: { decidedBy: null, winnerScore: 1, secondScore: 1 } }).outcome).toBe("tied");
    expect(decisionChain({ selection: "automatic", secondChoice: { decidedBy: "magic", winnerScore: 1, secondScore: 0 } }).outcome).toBe("tied");
    expect(decisionChain({ selection: "automatic", secondChoice: null }).outcome).toBe("alone");
    expect(decisionChain({ selection: "none", secondChoice: null }).steps).toEqual([]);
    expect(decisionChain(null).outcome).toBe("none");
  });
});
