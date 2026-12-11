import { describe, expect, it } from "vitest";
import { quarantineBytesText, quarantineStateText } from "./quarantine-contents.js";

describe("quarantine contents (OP083)", () => {
  it("only an unchanged file is calm", () => {
    expect(quarantineStateText("unchanged").warning).toBe(false);
    for (const state of ["changed", "missing", "not_a_file", "outside_root"] as const)
      expect(quarantineStateText(state).warning).toBe(true);
  });
  it("names what the bytes say, or that they are not recognised", () => {
    expect(quarantineBytesText({ declaredKind: "media", detectedType: "pe-executable" })).toContain("pe-executable");
    expect(quarantineBytesText({ declaredKind: "media", detectedType: null })).not.toBeNull();
    expect(quarantineBytesText({ declaredKind: null, detectedType: null })).toBeNull();
  });
});
