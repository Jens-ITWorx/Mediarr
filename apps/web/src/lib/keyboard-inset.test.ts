import { describe, expect, it } from "vitest";
import { keyboardInset } from "./keyboard-inset.js";

describe("keyboardInset (MA060)", () => {
  it("measures the part of the layout the keyboard covers", () => {
    expect(keyboardInset(844, { height: 508, offsetTop: 0 })).toBe(336);
    // iOS scrolls the visual viewport up while typing: the offset is not keyboard
    expect(keyboardInset(844, { height: 508, offsetTop: 40 })).toBe(296);
  });

  it("ignores toolbar wobble and missing viewport data", () => {
    expect(keyboardInset(844, { height: 790, offsetTop: 0 })).toBe(0);
    expect(keyboardInset(844, null)).toBe(0);
    expect(keyboardInset(0, { height: 0, offsetTop: 0 })).toBe(0);
  });
});
