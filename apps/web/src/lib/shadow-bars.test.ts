import { describe, expect, it } from "vitest";
import { shadowBars } from "./shadow-bars.js";

describe("shadow comparison as two bars (VI078)", () => {
  it("sets Mediarr's matching decisions against the old stack's", () => {
    expect(shadowBars({ compared: 20, same: 15, different: 3, other: 2 })).toEqual({
      oldStack: 20,
      sameInMediarr: 15,
      different: 3,
      other: 2,
      sameFraction: 0.75,
    });
  });

  it("draws nothing for a week without comparisons", () => {
    expect(shadowBars({ compared: 0, same: 0, different: 0, other: 0 })).toBeNull();
  });
});
