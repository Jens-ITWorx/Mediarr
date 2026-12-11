import { expect, it } from "vitest";
import { audiobookAudioPolicyPayload, readAudiobookAudioFacts, readAudiobookAudioPolicy } from "./audiobook-audio-facts.js";
const value = { status: "partial", codecs: ["aac", "mp3"], channels: [1, 2], bitrateKbps: { min: 32, max: 96 }, measuredParts: 2, totalParts: 3, belowFloorParts: 1, warning: "below_configured_floor", minimumBitrateKbps: 64 };
it("keeps mixed/partial stream measurements distinct from complete or unknown evidence", () => {
  expect(readAudiobookAudioFacts(value)?.bitrateKbps).toEqual({ min: 32, max: 96 });
  expect(readAudiobookAudioFacts({ ...value, status: "complete" })).toBeNull();
  expect(readAudiobookAudioFacts({ ...value, measuredParts: 4 })).toBeNull();
  expect(readAudiobookAudioFacts({ ...value, bitrateKbps: { min: 96, max: 32 } })).toBeNull();
  expect(readAudiobookAudioFacts({ ...value, minimumBitrateKbps: 0 })).toBeNull();
  expect(readAudiobookAudioFacts({ ...value, status: "unknown", codecs: [], channels: [], bitrateKbps: null, measuredParts: 0, belowFloorParts: 0, warning: null })?.status).toBe("unknown");
});
it("preserves zero-disabled and revision-bound warning policy without generation or quality-score fields", () => {
  const revision = "a".repeat(64);
  expect(audiobookAudioPolicyPayload("0", revision)).toEqual({ minimumBitrateKbps: 0, expectedRevision: revision });
  expect(audiobookAudioPolicyPayload("1025", revision)).toBeNull(); expect(audiobookAudioPolicyPayload("64.5", revision)).toBeNull();
  expect(readAudiobookAudioPolicy({ minimumBitrateKbps: 64, revision })?.minimumBitrateKbps).toBe(64);
});
