import { describe, expect, it, vi } from "vitest";
import { createLongPress, LONG_PRESS_MS } from "./long-press.js";

describe("createLongPress", () => {
  it("fires after holding still and swallows the click that ends the press", () => {
    vi.useFakeTimers();
    try {
      const fired = vi.fn();
      const press = createLongPress(fired);
      press.down(10, 10);
      press.move(14, 12);
      vi.advanceTimersByTime(LONG_PRESS_MS);
      expect(fired).toHaveBeenCalledTimes(1);
      press.up();
      expect(press.consumeClick()).toBe(true);
      expect(press.consumeClick()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats movement as a scroll and a short tap as a click", () => {
    vi.useFakeTimers();
    try {
      const fired = vi.fn();
      const press = createLongPress(fired);
      press.down(10, 10);
      press.move(10, 40);
      vi.advanceTimersByTime(LONG_PRESS_MS * 2);
      press.down(0, 0);
      vi.advanceTimersByTime(LONG_PRESS_MS - 1);
      press.up();
      vi.advanceTimersByTime(LONG_PRESS_MS);
      expect(fired).not.toHaveBeenCalled();
      expect(press.consumeClick()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
