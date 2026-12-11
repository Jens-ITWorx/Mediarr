import { describe, expect, it } from "vitest";
import { STALL_AFTER_MS, StallTracker } from "./stall.js";

describe("StallTracker", () => {
  it("reports a stall once progress has not moved for the window, since its last change", () => {
    const stalls = new StallTracker();
    expect(stalls.observe("a", 0.4, true, 1_000)).toBeNull();
    expect(stalls.observe("a", 0.4, true, 1_000 + STALL_AFTER_MS - 1)).toBeNull();
    expect(stalls.observe("a", 0.4, true, 1_000 + STALL_AFTER_MS)).toBe(1_000);
  });

  it("clears on movement, completion, unknown progress or an inactive row", () => {
    const stalls = new StallTracker();
    stalls.observe("a", 0.4, true, 0);
    expect(stalls.observe("a", 0.5, true, STALL_AFTER_MS)).toBeNull();
    expect(stalls.observe("a", 0.5, true, STALL_AFTER_MS * 2)).toBe(STALL_AFTER_MS);
    expect(stalls.observe("a", 1, true, STALL_AFTER_MS * 3)).toBeNull();
    expect(stalls.observe("b", null, true, 0)).toBeNull();
    stalls.observe("c", 0.2, true, 0);
    expect(stalls.observe("c", 0.2, false, STALL_AFTER_MS)).toBeNull();
    expect(stalls.observe("c", 0.2, true, STALL_AFTER_MS * 2)).toBeNull();
  });
});
