import { describe, expect, it } from "vitest";
import { activityTextMatches, normaliseActivityText, parseActivityNeedle } from "./activity-text-match.js";

describe("activity text match (OP023)", () => {
  it("normalises episode forms and separators", () => {
    expect(normaliseActivityText("The.Office.S1E3.720p")).toBe("the office s01e03 720p");
    expect(normaliseActivityText("the office 1x03")).toBe("the office s01e03");
  });

  it("parses episode codes, years and remaining words", () => {
    expect(parseActivityNeedle("Dune (2021)")).toEqual({ episodes: [], years: ["2021"], words: ["dune"] });
    expect(parseActivityNeedle("office 1x03")).toEqual({ episodes: ["s01e03"], years: [], words: ["office"] });
  });

  it("matches S01E03 and 1x03 against either spelling in a release name", () => {
    expect(activityTextMatches("The.Office.S01E03.1080p.WEB", "1x03")).toBe(true);
    expect(activityTextMatches("The Office 1x03", "S01E03")).toBe(true);
    expect(activityTextMatches("The.Office.S01E03.1080p", "office s01e03")).toBe(true);
    expect(activityTextMatches("The.Office.S01E13.1080p", "S01E03")).toBe(false);
    expect(activityTextMatches("The.Office.S01E03", "parks 1x03")).toBe(false);
  });

  it("matches a year as its own token, with or without brackets", () => {
    expect(activityTextMatches("Dune.2021.2160p.UHD", "Dune (2021)")).toBe(true);
    expect(activityTextMatches("Dune (2021)", "2021")).toBe(true);
    expect(activityTextMatches("Dune.1984.1080p", "Dune (2021)")).toBe(false);
  });

  it("keeps the plain substring rule for ordinary text", () => {
    expect(activityTextMatches("movie:42 acquisition", "movie:4")).toBe(true);
    expect(activityTextMatches("Blade Runner", "runner")).toBe(true);
    expect(activityTextMatches("Blade.Runner", "blade runner")).toBe(true);
    expect(activityTextMatches("Alien", "")).toBe(true);
  });
});
