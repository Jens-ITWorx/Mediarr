import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
function luminance(hex: string): number {
  const [r, g, b] = hex.match(/[a-f\d]{2}/gi)!.map((value) => Number.parseInt(value, 16) / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
}
describe("body text contrast", () => {
  for (const theme of ["dark", "light"] as const) {
    it(`keeps all neutral text readable on ${theme} surfaces`, () => {
      const declarations = theme === "dark" ? css.split("@media")[0]! : css.split("@media (prefers-color-scheme: light)")[1]!;
      const color = (name: string) => declarations.match(new RegExp(`--color-${name}:\\s*(#[a-f\\d]{6})`, "i"))![1]!;
      for (const text of ["ink", "ink-2", "ink-3"]) for (const surface of ["canvas", "raised", "interactive"]) {
        const a = luminance(color(text));
        const b = luminance(color(surface));
        expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
