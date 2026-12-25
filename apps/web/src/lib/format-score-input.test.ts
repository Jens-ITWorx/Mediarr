import { describe, expect, it } from "vitest";
import { invalidScoreFields, scoreFieldText, typedScore } from "./format-score-input.js";

describe("custom format score input", () => {
  it("accepts negative scores and keeps an incomplete minus visible", () => {
    expect(typedScore("-10")).toBe(-10);
    expect(typedScore(" 25 ")).toBe(25);
    expect(typedScore("-")).toBeNull();
    expect(typedScore("")).toBeNull();
    expect(scoreFieldText({ a: "-" }, "a", 50)).toBe("-");
  });

  it("shows the stored score until the field is edited", () => {
    expect(scoreFieldText({}, "a", -1000)).toBe("-1000");
    expect(scoreFieldText({}, "a", undefined)).toBe("0");
  });

  it("lists fields whose text is not a complete number", () => {
    expect(invalidScoreFields({ a: "-", b: "-5", c: "", d: "1e2" })).toEqual(["a", "c"]);
  });
});
