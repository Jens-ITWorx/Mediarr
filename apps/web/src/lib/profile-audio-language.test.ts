import { describe, expect, it } from "vitest";
import { languageFormats, preferredAudioLanguage, withAudioLanguage } from "./profile-audio-language.js";

const formats = [
  { id: "nl", name: "Dutch audio", language: ["dutch"] },
  { id: "fr", name: "French audio", language: ["french"] },
  { id: "x265", name: "x265", language: null },
  { id: "old", name: "From an older server" },
];

describe("ST022 preferred audio language per profile", () => {
  it("offers only single-language formats", () => {
    expect(languageFormats(formats).map((format) => format.id)).toEqual(["nl", "fr"]);
  });
  it("reads the highest positive language score as the preference", () => {
    expect(preferredAudioLanguage({ nl: 50, fr: 80, x265: 200 }, formats)?.format.id).toBe("fr");
    expect(preferredAudioLanguage({ nl: -100, x265: 10 }, formats)).toBeNull();
  });
  it("sets one preference, removes other positive language scores and keeps penalties and other formats", () => {
    expect(withAudioLanguage({ fr: 80, x265: 20, nl: 0 }, formats, "nl", 100)).toEqual({ x265: 20, nl: 100 });
    expect(withAudioLanguage({ fr: -50, nl: 30 }, formats, null, 0)).toEqual({ fr: -50 });
  });
});
