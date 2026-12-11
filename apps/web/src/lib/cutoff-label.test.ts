import { describe, expect, it } from "vitest";
import { cutoffLabel } from "./cutoff-label.js";

describe("cutoff label", () => {
  it("says whether the cutoff is met or an upgrade is possible", () => {
    expect(cutoffLabel({ quality: "Bluray-2160p", met: true, upgradesAllowed: true })).toBe(
      "Cutoff Bluray-2160p met"
    );
    expect(cutoffLabel({ quality: "Bluray-2160p", met: false, upgradesAllowed: true })).toBe(
      "Upgrade possible to Bluray-2160p"
    );
    expect(cutoffLabel({ quality: "Bluray-2160p", met: false, upgradesAllowed: false })).toBe(
      "Below cutoff Bluray-2160p · upgrades off"
    );
  });
});
