import { describe, expect, it } from "vitest";
import { ROW_TOGGLE_IGNORE, rowClickToggles } from "./row-toggle.js";

describe("whole-row toggle (MA071)", () => {
  const at = (inside: boolean) => ({ closest: (selector: string) => (selector === ROW_TOGGLE_IGNORE && inside ? {} : null) });
  it("toggles from plain row content", () => {
    expect(rowClickToggles(at(false))).toBe(true);
  });
  it("leaves controls, a text selection and missing targets alone", () => {
    expect(rowClickToggles(at(true))).toBe(false);
    expect(rowClickToggles(at(false), true)).toBe(false);
    expect(rowClickToggles(null)).toBe(false);
  });
});