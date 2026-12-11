import { expect, it } from "vitest";
import { readAudioLanguageClaim, audioLanguageClaimSearchPath } from "./audio-language-claim.js";
const mismatch = { state: "mismatch", claimedLanguage: "nl", measuredLanguages: ["en"], source: "import-release-claim", reason: "different-language", analyzedAt: "2026-11-16T10:00:00.000Z" };
it("accepts only a single explicit, timestamped import claim versus one distinct measured language", () => {
  expect(readAudioLanguageClaim(mismatch)?.state).toBe("mismatch");
  expect(readAudioLanguageClaim({ ...mismatch, measuredLanguages: ["nl"] })).toBeNull();
  expect(readAudioLanguageClaim({ ...mismatch, measuredLanguages: ["en", "fr"] })).toBeNull();
  expect(readAudioLanguageClaim({ ...mismatch, measuredLanguages: ["eng"] })).toBeNull();
  expect(readAudioLanguageClaim({ ...mismatch, source: null })).toBeNull();
  expect(readAudioLanguageClaim({ ...mismatch, analyzedAt: null })).toBeNull();
  expect(readAudioLanguageClaim({ ...mismatch, state: "match", measuredLanguages: ["nl"], reason: null })?.state).toBe("match");
  expect(readAudioLanguageClaim({ ...mismatch, state: "unknown", claimedLanguage: null, measuredLanguages: [], source: null, analyzedAt: null, reason: "legacy-unbound" })?.state).toBe("unknown");
});
it("builds only canonical movie/episode Explorer handoffs without a guessed representation tag", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const path = audioLanguageClaimSearchPath({ resourceRef: `episode:${id}`, title: "Series & title" });
  expect(path).toBe(`/explorer?resourceRef=episode%3A${id}&title=Series%20%26%20title`);
  expect(path).not.toContain("representationTag");
  expect(audioLanguageClaimSearchPath({ resourceRef: "movie:../private", title: "Bad" })).toBeNull();
  expect(audioLanguageClaimSearchPath({ resourceRef: `series:${id}`, title: "Unbound" })).toBeNull();
  expect(audioLanguageClaimSearchPath({ resourceRef: `movie:${id}`, title: "Unsafe\u0000" })).toBeNull();
});
