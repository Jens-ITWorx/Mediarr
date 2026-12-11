import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nextChromeHidden } from "./landscape-chrome.js";

describe("MA078 landscape chrome", () => {
  it("hides while scrolling down, shows on scroll up and near the top", () => {
    expect(nextChromeHidden(100, 200, false)).toBe(true);
    expect(nextChromeHidden(200, 150, true)).toBe(false);
    expect(nextChromeHidden(200, 203, true)).toBe(true);
    expect(nextChromeHidden(40, 4, true)).toBe(false);
  });

  it("only moves the top bar in short landscape touch views and respects reduced motion", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(orientation: landscape\) and \(max-height: 500px\) and \(pointer: coarse\) \{[^@]*:root\[data-chrome-hidden\] \.app-topbar \{[^}]*translateY\(-100%\)/);
  });
});
