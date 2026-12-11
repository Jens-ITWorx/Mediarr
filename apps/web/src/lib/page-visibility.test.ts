import { describe, expect, it } from "vitest";
import { PAGE_HIDDEN_ATTRIBUTE, startPageVisibilityFlag } from "./page-visibility.js";

describe("hidden tab pauses animations (MA044)", () => {
  it("mirrors the visibility state onto <html> and stops when disposed", () => {
    const flags = new Map<string, boolean>();
    let listener: (() => void) | null = null;
    const doc = {
      visibilityState: "visible",
      documentElement: { toggleAttribute: (name: string, force: boolean) => flags.set(name, force) },
      addEventListener: (_: "visibilitychange", fn: () => void) => (listener = fn),
      removeEventListener: () => (listener = null),
    };
    const stop = startPageVisibilityFlag(doc);
    expect(flags.get(PAGE_HIDDEN_ATTRIBUTE)).toBe(false);
    doc.visibilityState = "hidden";
    listener!();
    expect(flags.get(PAGE_HIDDEN_ATTRIBUTE)).toBe(true);
    stop();
    expect(listener).toBeNull();
  });
});
