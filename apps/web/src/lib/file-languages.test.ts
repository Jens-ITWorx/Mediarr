import { describe, expect, it } from "vitest";
import { languageCode, languageName, subtitleTrackSummary, summarizeFileLanguages } from "./file-languages.js";

describe("summarizeFileLanguages", () => {
  it("collects audio languages with their widest layout and subtitle languages", () => {
    const files = [
      {
        media_info: JSON.stringify({
          audio: [
            { codec: "eac3", channels: 6, language: "eng" },
            { codec: "aac", channels: 2, language: "dut" },
          ],
          subtitles: [{ language: "nld" }, { language: "eng", forced: true }, { language: "und" }],
        }),
      },
      { media_info: JSON.stringify({ audio: [{ channels: 8, language: "en" }] }) },
      { media_info: JSON.stringify({ audio: [{ channels: 2, language: "fre" }] }), missing_since: "2026-01-01" },
      { media_info: "not json" },
    ];
    expect(summarizeFileLanguages(files)).toEqual({
      audio: [
        { language: "EN", layout: "7.1" },
        { language: "NL", layout: "2.0" },
      ],
      subtitles: ["NL", "EN"],
    });
  });

  it("ignores unknown and undetermined languages", () => {
    expect(languageCode("und")).toBeNull();
    expect(languageCode("")).toBeNull();
    expect(languageCode("pt-BR")).toBe("PT");
    expect(languageCode(42)).toBeNull();
  });
});

describe("subtitle track names (AU-E03)", () => {
  it("names languages in the interface language and merges ISO 639-1/-2 duplicates", () => {
    const tracks = [{ language: "eng" }, { language: "eng" }, { language: "fr" }, { language: "fre" }, { language: "spa", forced: true }, { language: "und" }];
    expect(subtitleTrackSummary(tracks, "nl").map((s) => s.label)).toEqual(["Engels", "Frans", "Spaans"]);
    expect(subtitleTrackSummary(tracks, "nl")[2]).toMatchObject({ forced: true, hearingImpaired: false });
  });
  it("keeps forced and SDH tracks apart from the full track", () => {
    const tracks = [{ language: "eng" }, { language: "eng", hearingImpaired: true }];
    expect(subtitleTrackSummary(tracks, "en")).toEqual([
      { label: "English", forced: false, hearingImpaired: false },
      { label: "English", forced: false, hearingImpaired: true },
    ]);
  });
  it("falls back to the code when there is no name", () => {
    expect(languageName("xx", "nl")).toBe("XX");
    expect(languageName(null, "nl")).toBeNull();
  });
});
