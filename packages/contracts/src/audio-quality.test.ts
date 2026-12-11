import { describe, expect, it } from "vitest";
import {
  audioCodecQualityTier,
  audioStreamQualityTier,
  musicAudioFormatClaimTier,
} from "./audio-quality.js";

describe("typed audio quality evidence", () => {
  it.each(["flac", "alac", "ape", "pcm_s16le", "pcm_s24be", "pcm_f32le", "pcm_s16le_planar"])(
    "recognizes explicit lossless codec %s",
    (codec) => expect(audioCodecQualityTier(codec)).toBe("lossless")
  );
  it.each(["mp3", "aac", "opus", "vorbis", "pcm_mulaw", "pcm_alaw"])(
    "recognizes explicit lossy codec %s",
    (codec) => expect(audioCodecQualityTier(codec)).toBe("lossy")
  );
  it.each(["wav", "aiff", "wv", "wavpack", "pcm_unknown", "flac ", "unknown", "", null, 1])(
    "does not grant codec quality from ambiguous evidence %j",
    (codec) => expect(audioCodecQualityTier(codec)).toBe("unknown")
  );
  it("keeps extension claims distinct from probed quality", () => {
    expect(musicAudioFormatClaimTier("wav")).toBe("lossless");
    expect(audioCodecQualityTier("pcm_mulaw")).toBe("lossy");
    expect(musicAudioFormatClaimTier("m4a")).toBe("lossy");
    expect(audioCodecQualityTier("alac")).toBe("lossless");
    expect(musicAudioFormatClaimTier("wv")).toBe("lossless");
    expect(audioCodecQualityTier("wavpack")).toBe("unknown");
  });
  it("requires evidence from every actual stream", () => {
    expect(audioStreamQualityTier([])).toBe("none");
    expect(audioStreamQualityTier(["flac", "alac"])).toBe("lossless");
    expect(audioStreamQualityTier(["flac", "mp3"])).toBe("lossy");
    expect(audioStreamQualityTier(["mp3", "unknown"])).toBe("unknown");
    expect(audioStreamQualityTier(["flac", null])).toBe("unknown");
  });
});
