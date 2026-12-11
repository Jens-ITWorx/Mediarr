import { expect, it } from "vitest";
import { readPosterPreference } from "./poster-preference.js";
it("requires the explicit Dutch/manual-first/fallback global contract, never inferred country variants", () => {
  const value = { preferDutch: false, revision: "a".repeat(64), source: "global-poster-policy", language: "nl", fallback: "existing-artwork", manualSelectionFirst: true };
  expect(readPosterPreference(value)?.preferDutch).toBe(false);
  expect(readPosterPreference({ ...value, language: "nl-be" })).toBeNull();
  expect(readPosterPreference({ ...value, manualSelectionFirst: false })).toBeNull();
  expect(readPosterPreference({ ...value, fallback: "remote-image" })).toBeNull();
});
