import { describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy, type DecisionTarget } from "./decision.js";
import { parseRelease } from "./parser.js";
import { classifyQuality } from "./qualities.js";

const policy: DecisionPolicy = {
  profileId: "video",
  allowedQualities: ["WEBDL-1080p"],
  cutoff: "WEBDL-1080p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 0,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};

function evaluate(title: string, wanted: string) {
  const release = {
    indexerId: "fixture",
    indexerName: "Fixture",
    protocol: "torrent" as const,
    title,
    guid: title,
    downloadUrl: null,
    magnetUrl: null,
    infohash: null,
    sizeBytes: 1000,
    publishDate: null,
    seeders: 10,
    leechers: 0,
    categories: [2000],
    flags: [],
  };
  const group: ReleaseGroup = {
    key: title,
    title,
    sizeBytes: 1000,
    infohash: null,
    bestSeeders: 10,
    sources: [release],
  };
  const target: DecisionTarget = { resourceRef: "movie:fixture", domain: "movie", title: wanted };
  return new DecisionEngine({} as Db).evaluate([group], target, policy)[0]!;
}

describe("release identity and source evidence", () => {
  it("matches Unicode titles across canonical composition and punctuation", () => {
    expect(evaluate("Amélie.2001.1080p.WEB-DL", "Ame\u0301lie").accepted).toBe(true);
    expect(evaluate("千と千尋の神隠し.2001.1080p.WEB-DL", "千と千尋の神隠し").accepted).toBe(true);
  });

  it("matches scene spellings without accents, apostrophes or an ampersand", () => {
    expect(evaluate("Amelie.2001.1080p.WEB-DL", "Amélie").accepted).toBe(true);
    expect(evaluate("Oceans.Eleven.2001.1080p.WEB-DL", "Ocean's Eleven").accepted).toBe(true);
    expect(evaluate("Fast.and.Furious.2009.1080p.WEB-DL", "Fast & Furious").accepted).toBe(true);
  });

  it("a longer name is another title unless the rest is a year or a country tag", () => {
    const rejected = (title: string, wanted: string) =>
      evaluate(title, wanted).rejections.some((r) => r.includes("does not match"));
    expect(rejected("House.of.the.Dragon.1080p.WEB-DL", "House")).toBe(true);
    expect(rejected("Star.Trek.Discovery.1080p.WEB-DL", "Star Trek")).toBe(true);
    expect(rejected("The.Office.US.1080p.WEB-DL", "The Office")).toBe(false);
    expect(rejected("The.Office.1080p.WEB-DL", "The Office (US)")).toBe(false);
  });

  it("keeps distinct Unicode titles and empty extracted titles from matching", () => {
    expect(
      evaluate("東京.1080p.WEB-DL", "大阪").rejections.some((r) => r.includes("does not match"))
    ).toBe(true);
    expect(
      evaluate("!!!.1080p.WEB-DL", "???").rejections.some((r) => r.includes("does not match"))
    ).toBe(true);
  });

  it("rejects known resolution without source evidence under a video policy", () => {
    const parsed = parseRelease("Dune.2021.1080p.x265");
    expect(parsed.quality).toEqual({ source: "unknown", resolution: 1080 });
    expect(classifyQuality(parsed.quality)).toBe("Unknown");
    expect(classifyQuality({ source: "unknown", resolution: 480 })).toBe("Unknown");
    expect(evaluate("Dune.2021.1080p.x265", "Dune").rejections).toContain(
      "quality could not be determined"
    );
  });
});

describe("a series release is never a film", () => {
  it("rejects season packs, episodes and dated episodes for a film of the same title", () => {
    for (const title of ["Fargo.S01.1080p.WEB-DL", "Fargo.S01E02.1080p.WEB-DL", "Fargo.2024.03.05.1080p.WEB-DL"]) {
      const result = evaluate(title, "Fargo");
      expect(result.accepted, title).toBe(false);
      expect(result.rejections, title).toContain("release is a series season or episode, not a film");
    }
    expect(evaluate("Fargo.1996.1080p.WEB-DL", "Fargo").accepted).toBe(true);
  });
});
