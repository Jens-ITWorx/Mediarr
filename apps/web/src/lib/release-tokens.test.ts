import { describe, expect, it } from "vitest";
import { relativeSize, releaseTokens, seederLevel, type ParsedReleaseFacts } from "./release-tokens.js";

const base: ParsedReleaseFacts = {
  quality: { source: "bluray", resolution: 2160 },
  videoCodec: "x265",
  audioCodecs: ["TrueHD", "Atmos"],
  hdr: ["DV", "HDR10"],
  languages: ["nl", "en"],
  releaseGroup: "FraMeSToR",
  editions: ["Extended"],
  proper: false,
  repack: true,
  real: false,
  version: null,
};

describe("releaseTokens (VI001)", () => {
  it("splits a parsed release into readable tokens in reading order", () => {
    expect(releaseTokens(base, 25).map((token) => `${token.kind}:${token.label}`)).toEqual([
      "resolution:2160p",
      "source:Blu-ray",
      "codec:x265",
      "hdr:DV",
      "hdr:HDR10",
      "audio:TrueHD",
      "audio:Atmos",
      "language:NL",
      "language:EN",
      "edition:Extended",
      "revision:REPACK",
      "group:FraMeSToR",
      "score:CF +25",
    ]);
  });

  it("omits unknown facts and never repeats a token", () => {
    const tokens = releaseTokens({
      ...base,
      quality: { source: "unknown", resolution: null },
      videoCodec: null,
      audioCodecs: ["AAC", "AAC"],
      hdr: [],
      languages: [],
      releaseGroup: null,
      editions: [],
      repack: false,
      version: 2,
    });
    expect(tokens).toEqual([
      { kind: "audio", label: "AAC" },
      { kind: "revision", label: "v2" },
    ]);
    expect(releaseTokens(base, -10).at(-1)).toEqual({ kind: "score", label: "CF -10" });
  });
});

describe("release size and swarm signals (VI004, VI005)", () => {
  it("rates a swarm by its seeders", () => {
    expect(seederLevel(0)).toBe("few");
    expect(seederLevel(4)).toBe("few");
    expect(seederLevel(5)).toBe("enough");
    expect(seederLevel(50)).toBe("many");
    expect(seederLevel(null)).toBeNull();
  });
  it("sizes a release against the largest one", () => {
    expect(relativeSize(5, 10)).toBe(0.5);
    expect(relativeSize(10, 10)).toBe(1);
    expect(relativeSize(null, 10)).toBeNull();
    expect(relativeSize(5, null)).toBeNull();
  });
});
