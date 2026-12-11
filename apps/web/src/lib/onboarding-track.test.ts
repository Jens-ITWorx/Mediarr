import { describe, expect, it } from "vitest";
import { hiddenOnboardingSteps } from "./onboarding-flow.js";

describe("SN070 onboarding track", () => {
  it("never hides a core step", () => {
    for (const track of ["new", "restore", "migrate", "rebuild"] as const)
      for (const core of ["indexers", "clients", "library"] as const)
        expect(hiddenOnboardingSteps(track)).not.toContain(core);
  });
  it("hides what a track does not need, unless all steps are shown", () => {
    expect(hiddenOnboardingSteps(null)).toEqual([]);
    expect(hiddenOnboardingSteps("new")).toEqual([]);
    expect(hiddenOnboardingSteps("restore")).toContain("notifications");
    expect(hiddenOnboardingSteps("migrate")).not.toContain("seerr");
    expect(hiddenOnboardingSteps("rebuild", true)).toEqual([]);
  });
});
