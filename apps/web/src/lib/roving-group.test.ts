import { describe, expect, it, vi } from "vitest";
import type { KeyboardEvent } from "react";
import { onRovingKeyDown, rovingIndex, rovingTabStop } from "./roving-group.js";

describe("chip groups with one Tab stop (MA097)", () => {
  it("moves with the arrows, wraps and jumps with Home and End", () => {
    expect(rovingIndex(0, 3, "ArrowRight")).toBe(1);
    expect(rovingIndex(2, 3, "ArrowRight")).toBe(0);
    expect(rovingIndex(0, 3, "ArrowLeft")).toBe(2);
    expect(rovingIndex(1, 3, "ArrowDown")).toBe(2);
    expect(rovingIndex(1, 3, "ArrowUp")).toBe(0);
    expect(rovingIndex(1, 3, "Home")).toBe(0);
    expect(rovingIndex(1, 3, "End")).toBe(2);
    expect(rovingIndex(1, 3, "Enter")).toBeNull();
    expect(rovingIndex(-1, 3, "ArrowRight")).toBeNull();
    expect(rovingIndex(0, 0, "ArrowRight")).toBeNull();
  });
  it("puts the Tab stop on the selected option, else the first enabled one", () => {
    expect(rovingTabStop([false, true, false])).toBe(1);
    expect(rovingTabStop([false, false])).toBe(0);
    expect(rovingTabStop([false, false, false], [true, false, false])).toBe(1);
    expect(rovingTabStop([false, true], [false, true])).toBe(0);
  });
  it("moves focus and activates tabs/radios while skipping disabled options", () => {
    const option = (disabled = false) => ({ matches: () => disabled, focus: vi.fn(), click: vi.fn() });
    const first = option();
    const disabled = option(true);
    const last = option();
    vi.stubGlobal("document", { activeElement: first });
    try {
      const event = { currentTarget: { querySelectorAll: () => [first, disabled, last] }, key: "ArrowRight", preventDefault: vi.fn() };
      onRovingKeyDown(event as unknown as KeyboardEvent<HTMLElement>, true);
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(last.focus).toHaveBeenCalledOnce();
      expect(last.click).toHaveBeenCalledOnce();
      expect(disabled.focus).not.toHaveBeenCalled();
      expect(disabled.click).not.toHaveBeenCalled();
      onRovingKeyDown({ ...event, key: "Home" } as unknown as KeyboardEvent<HTMLElement>, true);
      expect(first.focus).toHaveBeenCalledOnce();
      expect(first.click).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
