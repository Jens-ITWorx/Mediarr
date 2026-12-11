import { describe, expect, it } from "vitest";
import {
  AudioRenditionTargetSchema,
  audioRenditionClaim,
  audioRenditionObservation,
} from "./audio-rendition-target.js";

const lossless = { version: 1, tier: "lossless" } as const;
const lossy = { version: 1, tier: "lossy" } as const;
const flac = { ...lossless, codec: "flac" };
const mp3 = { ...lossy, codec: "mp3" };

describe("explicit audio rendition targets, distinct from minimum quality tiers", () => {
  it.each([
    lossless,
    lossy,
    flac,
    mp3,
    { ...lossless, codec: "pcm_s24be" },
    { ...lossy, codec: "opus" },
  ])("accepts a bounded explicit target %j", (target) => {
    expect(AudioRenditionTargetSchema.parse(target)).toEqual(target);
  });
  it.each([
    {},
    { minFormatTier: "lossy" },
    { tier: "lossy" },
    { ...lossy, version: 2 },
    { ...lossy, tier: "unknown" },
    { ...lossy, codec: "flac" },
    { ...lossless, codec: "mp3" },
    { ...lossless, codec: "wav" },
    { ...lossless, codec: "wavpack" },
    { ...lossy, codec: "MP3" },
    { ...lossless, codec: "flac " },
    { ...lossy, minBitrate: 320 },
    { ...lossy, root: "/media" },
  ])("refuses ambiguous, conflicting or unsupported targets %j", (target) => {
    expect(AudioRenditionTargetSchema.safeParse(target).success).toBe(false);
    expect(audioRenditionObservation(target, ["mp3"]).status).toBe("unknown");
    expect(audioRenditionClaim(target, ["mp3"]).status).toBe("unknown");
  });
  it("does not treat a lossy rendition goal as a lower bound", () => {
    expect(audioRenditionObservation(lossy, ["flac"]).status).toBe("mismatch");
    expect(audioRenditionObservation(lossy, ["mp3", "flac"]).status).toBe("mismatch");
    expect(audioRenditionObservation(lossy, ["mp3", "opus"]).status).toBe("matches");
    expect(audioRenditionObservation(lossless, ["flac", "alac"]).status).toBe("matches");
    expect(audioRenditionObservation(lossless, ["flac", "mp3"]).status).toBe("mismatch");
  });
  it("checks the exact codec on every observed stream", () => {
    expect(audioRenditionObservation(flac, ["flac", "alac"]).status).toBe("mismatch");
    expect(audioRenditionObservation(mp3, ["mp3", "aac"]).status).toBe("mismatch");
    expect(audioRenditionObservation(flac, ["FLAC", "flac"])).toEqual({
      stage: "observed",
      status: "matches",
    });
    expect(audioRenditionObservation(lossless, ["flac", "wavpack"]).status).toBe("unknown");
    expect(audioRenditionObservation(lossy, ["mp3", null]).status).toBe("unknown");
    expect(audioRenditionObservation(lossy, []).status).toBe("mismatch");
  });
  it("keeps extension claims separate and refuses to guess container codec or hybrid mode", () => {
    expect(audioRenditionClaim(flac, ["flac"])).toEqual({ stage: "claim", status: "matches" });
    expect(audioRenditionClaim(mp3, ["MP3", "mp3"]).status).toBe("matches");
    expect(audioRenditionClaim(lossy, ["flac"]).status).toBe("mismatch");
    expect(audioRenditionClaim(lossless, ["mp3"]).status).toBe("mismatch");
    for (const extension of ["wav", "aiff", "m4a", "ogg", "wv", null, "unknown", "flac "]) {
      expect(audioRenditionClaim(flac, [extension]).status).toBe("unknown");
      expect(audioRenditionClaim(lossy, [extension]).status).toBe("unknown");
    }
    expect(audioRenditionClaim(mp3, ["mp3", "aac"]).status).toBe("mismatch");
    expect(audioRenditionClaim(mp3, ["mp3", "m4a"]).status).toBe("unknown");
  });
  it("bounds evidence and never uses sparse or missing observations as proof", () => {
    expect(audioRenditionObservation(flac, Array(2)).status).toBe("unknown");
    expect(audioRenditionClaim(flac, Array(2)).status).toBe("unknown");
    expect(audioRenditionClaim(flac, []).status).toBe("mismatch");
    expect(audioRenditionObservation(flac, Array(257).fill("flac")).status).toBe("unknown");
    expect(audioRenditionClaim(flac, Array(10001).fill("flac")).status).toBe("unknown");
  });
});
