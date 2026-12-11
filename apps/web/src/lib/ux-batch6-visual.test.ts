import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** Source-level guards for presentational batch-6 items that have no pure logic of their own. */
describe("UX batch 6 presentational guards", () => {
  it("VI073: disabling two-factor authentication sits in the danger zone at the bottom of its panel", () => {
    const ui = read("../components/ui/index.tsx");
    expect(ui).toMatch(/export function DangerZone/);
    expect(ui).toMatch(/t\("vi073\.dangerZone"\)/);
    const page = read("../pages/SecurityPage.tsx");
    const zone = page.indexOf("<DangerZone>");
    const disable = page.indexOf('t("securityPage.disableTwoFactorAuthentication")');
    const regenerate = page.indexOf('t("securityPage.regenerateRecoveryCodes")');
    expect(zone).toBeGreaterThan(regenerate);
    expect(disable).toBeGreaterThan(zone);
    expect(page.indexOf("</DangerZone>")).toBeGreaterThan(disable);
  });

  it("VI032: hero genres link to their library with the genre filter", () => {
    const facts = read("../components/TitleFacts.tsx");
    expect(facts).toMatch(/to=\{genreLibrary\}\s+search=\{\{ genre \}\}/);
    expect(read("../pages/DetailPage.tsx")).toContain('<TitleFacts facts={m.facts} genreLibrary="/movies" />');
    expect(read("../pages/SeriesDetailPage.tsx")).toContain('genreLibrary="/series"');
  });

  it("VI034: the original title renders before the facts line", () => {
    const facts = read("../components/TitleFacts.tsx");
    expect(facts.indexOf('t("vi034.originalTitle")')).toBeGreaterThan(0);
    expect(facts.indexOf('t("vi034.originalTitle")')).toBeLessThan(facts.indexOf("parts.join"));
  });
});
