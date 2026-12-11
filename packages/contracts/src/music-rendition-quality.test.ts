import { describe, expect, it } from "vitest";
import { evaluateMusicRenditionQuality } from "./music-rendition-quality.js";

const lossless = { version: 1, tier: "lossless", codec: "flac" } as const;
const lossy = { version: 1, tier: "lossy", codec: "mp3" } as const;
const tech = (codec: string, extra: Partial<Record<"bitrate" | "sampleRate" | "bitsPerSample", number | null>> = {}) => ({
  codec,
  bitrate: null,
  sampleRate: null,
  bitsPerSample: null,
  ...extra,
});

/** Ledger #279 — better-quality verdicts come only from recorded analysis, never guessed. */
describe("music rendition quality verdict", () => {
  it("is unknown without analysis or with an unknown codec, never an upgrade", () => {
    expect(evaluateMusicRenditionQuality(lossless, null, null).status).toBe("unknown");
    expect(evaluateMusicRenditionQuality(lossless, null, tech("mystery")).status).toBe("unknown");
    expect(evaluateMusicRenditionQuality({ version: 9 }, null, tech("flac")).status).toBe("unknown");
    expect(evaluateMusicRenditionQuality(lossless, { minBitsPerSample: 2 }, tech("flac")).status).toBe(
      "unknown"
    );
  });

  it("wants an upgrade for lossy bytes in a lossless slot", () => {
    const verdict = evaluateMusicRenditionQuality(lossless, null, tech("mp3", { bitrate: 320_000 }));
    expect(verdict).toEqual({ status: "upgrade_wanted", reasons: ["Lossy mp3 in a lossless slot."] });
  });

  it("treats a pure format change as off target, never as an upgrade", () => {
    expect(evaluateMusicRenditionQuality(lossy, null, tech("flac")).status).toBe("off_target");
    // ALAC in a FLAC slot, even below a cutoff: a format change is not an upgrade
    expect(
      evaluateMusicRenditionQuality(lossless, { minBitsPerSample: 24 }, tech("alac", { bitsPerSample: 16 }))
    ).toEqual({ status: "off_target", reasons: ["alac in a flac slot; a format change is not an upgrade."] });
    expect(evaluateMusicRenditionQuality(lossy, null, tech("aac")).status).toBe("off_target");
    // a codec-less lossless goal accepts any lossless codec
    expect(evaluateMusicRenditionQuality({ version: 1, tier: "lossless" }, null, tech("alac")).status).toBe("meets");
  });

  it("applies explicit cutoffs per tier and reports missing values as unknown", () => {
    const hiRes = { minBitsPerSample: 24, minSampleRateHz: 96_000 };
    expect(
      evaluateMusicRenditionQuality(lossless, hiRes, tech("flac", { bitsPerSample: 16, sampleRate: 44_100 }))
    ).toMatchObject({ status: "upgrade_wanted", reasons: [expect.stringMatching(/16-bit/), expect.stringMatching(/44.1 kHz/)] });
    expect(
      evaluateMusicRenditionQuality(lossless, hiRes, tech("flac", { bitsPerSample: 24, sampleRate: 96_000 }))
        .status
    ).toBe("meets");
    expect(evaluateMusicRenditionQuality(lossless, hiRes, tech("flac", { bitsPerSample: 24 })).status).toBe(
      "unknown"
    );
    const portable = { minBitrateKbps: 256 };
    expect(evaluateMusicRenditionQuality(lossy, portable, tech("mp3", { bitrate: 192_000 })).status).toBe(
      "upgrade_wanted"
    );
    expect(evaluateMusicRenditionQuality(lossy, portable, tech("mp3", { bitrate: 320_000 })).status).toBe(
      "meets"
    );
    // without a cutoff only tier and codec count
    expect(evaluateMusicRenditionQuality(lossy, null, tech("mp3", { bitrate: 96_000 })).status).toBe("meets");
  });
});
