import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { englishCatalog as messages } from "../i18n/messages.js";
import { CHART_TOKENS, chartColorClass, chartLabelKey } from "./chart-palette.js";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const themes = {
  dark: css.split("@media")[0]!,
  light: css.split("@media (prefers-color-scheme: light)")[1]!.split("}")[0]!,
};
const token = (theme: string, name: string) =>
  theme.match(new RegExp(`--color-${name}:\\s*(#[0-9a-f]{6})`, "i"))?.[1]?.toLowerCase();

describe("one chart palette without gold (VI098)", () => {
  it("maps media types, aliases and unknown categories", () => {
    expect(chartColorClass("movie")).toBe("bg-domain-movie");
    expect(chartColorClass("episode")).toBe("bg-domain-episode");
    expect(chartColorClass("album")).toBe("bg-chart-music");
    expect(chartColorClass("something-else")).toBe("bg-chart-other");
    expect(chartColorClass(null)).toBe("bg-chart-other");
    expect(chartLabelKey("series")).toBe("wanted.domain.series");
    expect(chartLabelKey("unknown")).toBeNull();
  });

  it("defines every chart colour in both themes and none of them is gold", () => {
    for (const [name, theme] of Object.entries(themes)) {
      const accent = token(theme, "accent") ?? token(themes.dark, "accent");
      const values = CHART_TOKENS.map((chart) => token(theme, chart));
      expect(values.every(Boolean), `${name}: ${CHART_TOKENS.join(", ")}`).toBe(true);
      expect(values).not.toContain(accent);
      expect(new Set(values).size, `${name} colours are distinct`).toBe(values.length);
    }
  });

  it("has a label for every media type", () => {
    for (const domain of ["movie", "series", "music", "book", "audiobook", "comic", "podcast", "game", "creator"])
      expect(messages[chartLabelKey(domain)!]).toBeTruthy();
  });
});
