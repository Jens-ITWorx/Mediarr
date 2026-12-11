import { describe, expect, it } from "vitest";
import { scrollToRevealTab } from "./WorkspaceTabs.js";

describe("tab row keeps the active tab in view (MA073)", () => {
  const row = { scrollLeft: 100, clientWidth: 300 };
  it("leaves a visible tab alone", () => {
    expect(scrollToRevealTab(row, { offsetLeft: 150, offsetWidth: 80 })).toBe(100);
  });
  it("scrolls back to a tab cut off at the start", () => {
    expect(scrollToRevealTab(row, { offsetLeft: 40, offsetWidth: 80 })).toBe(40);
  });
  it("scrolls forward until a tab cut off at the end fits", () => {
    expect(scrollToRevealTab(row, { offsetLeft: 380, offsetWidth: 90 })).toBe(170);
  });
});
