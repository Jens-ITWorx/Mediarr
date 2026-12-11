import { describe, expect, it } from "vitest";
import { modeCapabilities } from "./observe-mode.js";

describe("what a special mode still allows (SN117)", () => {
  it("lists what works and what stands still", () => {
    expect(
      modeCapabilities({ mode: "safe", allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: false, allowsNewWork: true })
    ).toEqual({ works: ["read", "acquire", "background"], stopped: ["changes"] });
    expect(
      modeCapabilities({ mode: "drain", allowsNewAcquisition: false, allowsBackground: false, allowsDestructive: true, allowsNewWork: false })
    ).toEqual({ works: ["read", "changes"], stopped: ["acquire", "background", "newWork"] });
  });
  it("says nothing for an older server", () => {
    expect(modeCapabilities({ mode: "safe" })).toBeNull();
    expect(modeCapabilities(undefined)).toBeNull();
  });
});