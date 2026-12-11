import { describe, expect, it } from "vitest";
import { localizedOverview } from "./localized-overview.js";

describe("localized overview", () => {
  it("uses the Dutch summary in the Dutch interface", () => {
    expect(localizedOverview("nl", "English", "Nederlands")).toEqual({ text: "Nederlands", englishFallback: false });
  });
  it("marks the English fallback only in the Dutch interface", () => {
    expect(localizedOverview("nl", "English", null)).toEqual({ text: "English", englishFallback: true });
    expect(localizedOverview("en", "English", "Nederlands")).toEqual({ text: "English", englishFallback: false });
    expect(localizedOverview("nl", null, null)).toEqual({ text: null, englishFallback: false });
  });
});
