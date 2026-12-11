import { describe, expect, it } from "vitest";
import { shouldMoveFocusAfterNavigation } from "./route-focus.js";

const focus = (over: Partial<Parameters<typeof shouldMoveFocusAfterNavigation>[0]>) => ({
  idle: false,
  connected: true,
  inNavigation: false,
  editable: false,
  ...over,
});

describe("shouldMoveFocusAfterNavigation", () => {
  it("moves focus to the new heading when focus was lost or left in the shell", () => {
    expect(shouldMoveFocusAfterNavigation(focus({ idle: true }))).toBe(true);
    expect(shouldMoveFocusAfterNavigation(focus({ connected: false }))).toBe(true);
    expect(shouldMoveFocusAfterNavigation(focus({ inNavigation: true }))).toBe(true);
  });

  it("leaves focus a page placed itself, and never interrupts typing", () => {
    expect(shouldMoveFocusAfterNavigation(focus({}))).toBe(false);
    expect(shouldMoveFocusAfterNavigation(focus({ editable: true, inNavigation: true }))).toBe(false);
  });
});
