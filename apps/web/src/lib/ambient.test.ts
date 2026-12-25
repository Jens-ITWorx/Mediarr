import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ambientFrame, loopShouldRun, readContrast, readMotion } from "./ambient.js";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

describe("motion and contrast choices", () => {
  it("follows the system until a choice is made, and the choice wins afterwards", () => {
    expect(readMotion(null, false)).toBe("on");
    expect(readMotion(null, true)).toBe("off");
    expect(readMotion("on", true)).toBe("on");
    expect(readMotion("off", false)).toBe("off");
    expect(readMotion("nonsense", false)).toBe("on");
    expect(readContrast(null)).toBe("normal");
    expect(readContrast("high")).toBe("high");
  });

  it("runs the loop only while something runs, motion is on, the tab shows and a light exists", () => {
    const on = { system: "running", motion: "on", visible: true, elements: 1 } as const;
    expect(loopShouldRun(on)).toBe(true);
    expect(loopShouldRun({ ...on, system: "rest" })).toBe(false);
    expect(loopShouldRun({ ...on, system: "failing" })).toBe(false);
    expect(loopShouldRun({ ...on, motion: "off" })).toBe(false);
    expect(loopShouldRun({ ...on, visible: false })).toBe(false);
    expect(loopShouldRun({ ...on, elements: 0 })).toBe(false);
  });

  it("keeps every frame value within its range", () => {
    for (let at = 0; at < 20_000; at += 137) {
      const frame = ambientFrame(at);
      for (const value of Object.values(frame)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1.0001);
      }
    }
  });

  it("stops CSS motion as well, and gives high contrast in both themes", () => {
    expect(css).toMatch(/:root\[data-motion="off"\] \*,[\s\S]*?animation-iteration-count: 1 !important/);
    expect(css.match(/:root\[data-contrast="high"\] \{/g)).toHaveLength(2);
  });
});
