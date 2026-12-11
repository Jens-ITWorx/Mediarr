import { describe, expect, it } from "vitest";
import { swipeDragOffset, swipeOutcome } from "./swipe-reveal.js";

describe("OP044 swipe to reveal download actions", () => {
  it("reveals on a clear left swipe and hides on a right swipe", () => {
    expect(swipeOutcome(-80, 5, false)).toBe("reveal");
    expect(swipeOutcome(80, 5, true)).toBe("hide");
    expect(swipeOutcome(-80, 5, true)).toBe("none");
    expect(swipeOutcome(80, 5, false)).toBe("none");
  });

  it("ignores short or mostly vertical moves", () => {
    expect(swipeOutcome(-40, 0, false)).toBe("none");
    expect(swipeOutcome(-80, 70, false)).toBe("none");
    expect(swipeOutcome(Number.NaN, 0, false)).toBe("none");
  });

  it("follows the finger to the left only, within bounds", () => {
    expect(swipeDragOffset(-30, 2, false)).toBe(-30);
    expect(swipeDragOffset(-300, 2, false)).toBe(-96);
    expect(swipeDragOffset(40, 2, false)).toBe(0);
    expect(swipeDragOffset(-30, 60, false)).toBe(0);
    expect(swipeDragOffset(-30, 0, true)).toBe(0);
  });
});
