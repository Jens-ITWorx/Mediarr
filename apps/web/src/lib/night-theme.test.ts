import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nightThemeAttribute, readNightTheme } from "./night-theme.js";

describe("VI099 black night theme", () => {
  it("defaults to graphite and reads only a known choice", () => {
    expect(readNightTheme({ getItem: () => null })).toBe("graphite");
    expect(readNightTheme({ getItem: () => "black" })).toBe("black");
    expect(readNightTheme({ getItem: () => "neon" })).toBe("graphite");
    expect(readNightTheme({ getItem: () => { throw new Error("blocked"); } })).toBe("graphite");
    expect(nightThemeAttribute("black")).toBe("black");
    expect(nightThemeAttribute("graphite")).toBeNull();
  });

  it("only changes the dark appearance, to pure black, with dimmed artwork", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*:root\[data-night="black"\] \{[^}]*--color-canvas: #000/);
    expect(css).toMatch(/:root\[data-night="black"\] img\[src\*="\/artwork\/"\] \{[^}]*brightness/);
  });
});
