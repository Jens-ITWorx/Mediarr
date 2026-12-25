import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRelease } from "./parser.js";
import { classifyQuality } from "./qualities.js";

describe("movies", () => {
  it("a title word that starts like a tech token stays in the title", () => {
    expect(parseRelease("Doctor.Strange.in.the.Multiverse.of.Madness.2022.1080p.WEB-DL-GRP").title).toBe(
      "Doctor Strange in the Multiverse of Madness"
    );
    const property = parseRelease("Property.Brothers.S01E01.720p.HDTV.x264-GRP");
    expect(property.title).toBe("Property Brothers");
    const unknown = parseRelease("A.Complete.Unknown.2024.1080p.WEB-DL.DDP5.1.H.264-GRP");
    expect(unknown.title).toBe("A Complete Unknown");
    expect(unknown.isFullSeason).toBe(false);
    expect(parseRelease("Extended.Family.S01E02.1080p.WEB.h264-GRP").title).toBe("Extended Family");
    // After the year the same words are release tags again.
    expect(parseRelease("Aliens.1986.Extended.1080p.BluRay.x264-GRP").title).toBe("Aliens");
    expect(parseRelease("Show.Name.Complete.720p.WEB-DL-GRP").isFullSeason).toBe(true);
  });

  it("reads audio tags glued to the channel layout, and HDR10+", () => {
    expect(parseRelease("Movie.2023.1080p.WEB-DL.DDP5.1.H.264-GRP").audioCodecs).toEqual(["eac3"]);
    expect(parseRelease("Movie.2023.1080p.WEB-DL.AAC2.0.H.264-GRP").audioCodecs).toEqual(["aac"]);
    expect(parseRelease("Movie.2023.1080p.WEB-DL.DD2.0.H.264-GRP").audioCodecs).toEqual(["ac3"]);
    expect(parseRelease("Movie.2023.2160p.WEB-DL.HDR10+.HEVC-GRP").hdr).toEqual(["HDR10+"]);
    expect(parseRelease("Movie.2023.2160p.WEB-DL.HDR10Plus.HEVC-GRP").hdr).toEqual(["HDR10+"]);
    expect(parseRelease("Movie.2023.2160p.WEB-DL.HDR10.HEVC-GRP").hdr).toEqual(["HDR10"]);
  });

  it("a language or a number in the title is not a release tag or an anime episode", () => {
    const dispatch = parseRelease("The.French.Dispatch.2021.1080p.BluRay.x264-GRP");
    expect(dispatch.title).toBe("The French Dispatch");
    expect(dispatch.languages).toEqual([]);
    expect(parseRelease("Some.Movie.2021.FRENCH.1080p.BluRay.x264-GRP").languages).toEqual(["french"]);
    const apollo = parseRelease("Apollo.13.1995.1080p.BluRay.x264-GRP");
    expect(apollo.title).toBe("Apollo 13");
    expect(apollo.absoluteEpisodes).toEqual([]);
  });

  it("parses a standard scene movie release", () => {
    const p = parseRelease("The.Matrix.1999.1080p.BluRay.x264-RARBG");
    expect(p.title).toBe("The Matrix");
    expect(p.year).toBe(1999);
    expect(p.quality).toEqual({ source: "bluray", resolution: 1080 });
    expect(p.videoCodec).toBe("x264");
    expect(p.releaseGroup).toBe("RARBG");
    expect(p.seasons).toEqual([]);
  });

  it("FIXES the donor year trap: last year-like token wins", () => {
    expect(parseRelease("Blade.Runner.2049.2017.1080p.BluRay.DTS-HD.MA.5.1.x264-SPARKS").year).toBe(2017);
    expect(parseRelease("2012.2009.1080p.BluRay.x264-METIS").year).toBe(2009);
    expect(parseRelease("1917.2019.2160p.WEB-DL-GRP").year).toBe(2019);
  });

  it("FIXES the donor 4x4 trap: NxN needs a 2-3 digit episode", () => {
    const p = parseRelease("Rally.Movie.4x4.2015.1080p.BluRay-GRP");
    expect(p.seasons).toEqual([]);
    expect(p.episodes).toEqual([]);
    expect(p.year).toBe(2015);
  });

  it("parses HDR/DV/audio/edition metadata", () => {
    const p = parseRelease("Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR10.TrueHD.Atmos.7.1.H.265-FLUX");
    expect(p.hdr).toEqual(expect.arrayContaining(["DV", "HDR10"]));
    expect(p.audioCodecs).toContain("truehd-atmos");
    expect(p.videoCodec).toBe("x265");
    expect(classifyQuality(p.quality)).toBe("WEBDL-2160p");

    const imax = parseRelease("Oppenheimer.2023.IMAX.2160p.UHD.BluRay.REMUX.HDR10.HEVC-FraMeSToR");
    expect(imax.editions).toContain("imax");
    expect(classifyQuality(imax.quality)).toBe("Remux-2160p");

    const dc = parseRelease("Blade.Runner.Directors.Cut.1982.1080p.BluRay-GRP");
    expect(dc.editions).toContain("directors-cut");
  });

  it("detects proper/repack case-insensitively but REAL case-sensitively", () => {
    expect(parseRelease("Inception.2010.PROPER.720p.BluRay.x264-SPARKS").proper).toBe(true);
    expect(parseRelease("Parasite.2019.REPACK.1080p.WEBRip.x265-RARBG").repack).toBe(true);
    expect(parseRelease("Show.S01E01.REAL.PROPER.720p.HDTV-GRP").real).toBe(true);
    expect(parseRelease("Real.Steel.2011.1080p.BluRay-GRP").real).toBe(false); // lowercase word ≠ REAL
  });

  it("reads the source only after the title/year boundary", () => {
    const charlotte = parseRelease("Charlotte's Web 2006 720p HDTV");
    expect(charlotte.title).toBe("Charlotte's Web");
    expect(charlotte.quality.source).toBe("hdtv");
    expect(classifyQuality(charlotte.quality)).toBe("HDTV-720p");
    expect(classifyQuality(parseRelease("Charlottes.Web.2006.1080p.BluRay.x264-GRP").quality)).toBe("Bluray-1080p");
    expect(classifyQuality(parseRelease("Web.Therapy.S01E01.720p.HDTV.x264-GRP").quality)).toBe("HDTV-720p");
    // the same word after the boundary is still a source tag
    expect(classifyQuality(parseRelease("Web.Therapy.S01E01.720p.WEB.h264-GRP").quality)).toBe("WEBDL-720p");
    expect(parseRelease("Charlottes.Web.2006.720p").quality.source).toBe("unknown");
  });

  it("tells WEBRip from WEB-DL, however the WEB-Rip tag is separated", () => {
    for (const tag of ["WEB-Rip", "WEB.Rip", "WEBRip", "WEB Rip", "web-rip"])
      expect(classifyQuality(parseRelease(`Movie.2023.1080p.${tag}.x264-GRP`).quality), tag).toBe("WEBRip-1080p");
    for (const tag of ["WEB-DL", "WEB.DL", "WEBDL", "WEB"])
      expect(classifyQuality(parseRelease(`Movie.2023.1080p.${tag}.x264-GRP`).quality), tag).toBe("WEBDL-1080p");
  });

  it("detects early-reject sources (CAM/TS)", () => {
    expect(classifyQuality(parseRelease("New.Movie.2026.HDCAM.x264-SCUM").quality)).toBe("CAM");
    expect(classifyQuality(parseRelease("New.Movie.2026.HD-TS.x264-SCUM").quality)).toBe("TELESYNC");
  });

  it("parses languages including donor tags", () => {
    expect(parseRelease("Amelie.2001.FRENCH.1080p.BluRay.x264-LOST").languages).toContain("french");
    expect(parseRelease("Le.Fabuleux.2001.TRUEFRENCH.DVDRip.XviD-GRP").languages).toContain("french");
    expect(parseRelease("Film.2022.MULTI.VFF.1080p.WEB-DL-GRP").languages).toEqual(
      expect.arrayContaining(["multi", "french"])
    );
  });
});

describe("series", () => {
  it("parses single/multi/chained/range episodes", () => {
    expect(parseRelease("Breaking.Bad.S01E01.720p.HDTV.x264-CTU")).toMatchObject({
      title: "Breaking Bad",
      seasons: [1],
      episodes: [1],
    });
    expect(parseRelease("The.Office.S05E12E13.1080p.WEB-DL-LAZY").episodes).toEqual([12, 13]);
    expect(parseRelease("Show.S01E01-E03.1080p.WEBRip-GRP").episodes).toEqual([1, 2, 3]);
    expect(parseRelease("Show.S01E01-03.1080p.WEBRip-GRP").episodes).toEqual([1, 2, 3]);
    expect(parseRelease("Show.1x05.HDTV.x264-LOL")).toMatchObject({ seasons: [1], episodes: [5] });
    expect(parseRelease("Show.S1E5.720p.HDTV-GRP")).toMatchObject({ seasons: [1], episodes: [5] });
  });

  it("parses season packs including the donor's dotted-Season blind spot", () => {
    expect(parseRelease("Series.S02.COMPLETE.1080p.BluRay.x264-DEMAND")).toMatchObject({
      seasons: [2],
      isFullSeason: true,
    });
    // donor parsed NOTHING here (fixtures defect #3) — dotted separators now normalize
    expect(parseRelease("Series.Season.3.1080p.WEB-DL-GRP")).toMatchObject({
      seasons: [3],
      isFullSeason: true,
    });
    expect(parseRelease("Series.Season 4.1080p.WEB-DL-GRP")).toMatchObject({
      seasons: [4],
      isFullSeason: true,
    });
  });

  it("parses multi-season and complete-series packs", () => {
    const multi = parseRelease("Show.S01-S03.1080p.BluRay-GRP");
    expect(multi.seasons).toEqual([1, 2, 3]);
    expect(multi.isMultiSeason).toBe(true);
    const complete = parseRelease("Show.Complete.Series.720p.WEB-DL-GRP");
    expect(complete.isCompleteSeries).toBe(true);
  });

  it("parses daily-date episodes (donor could not)", () => {
    const p = parseRelease("Daily.Show.2024.03.15.720p.HDTV.x264-TVGRP");
    expect(p.airDate).toBe("2024-03-15");
    expect(p.title).toBe("Daily Show");
    expect(p.seasons).toEqual([]);
  });

  it("parses specials", () => {
    expect(parseRelease("Show.S00E01.Special.1080p.WEB-DL-GRP")).toMatchObject({
      seasons: [0],
      episodes: [1],
    });
  });
});

describe("anime", () => {
  it("parses absolute numbering (donor could not)", () => {
    const p = parseRelease("One.Piece.1071.1080p.WEB.x264-ANiME");
    expect(p.absoluteEpisodes).toEqual([1071]);
    expect(p.title).toBe("One Piece");
  });

  it("parses bracket-style groups with absolute episodes (donor could not)", () => {
    const p = parseRelease("[SubsPlease] Jujutsu Kaisen - 24 (1080p) [1A2B3C4D]");
    expect(p.releaseGroup).toBe("SubsPlease");
    expect(p.absoluteEpisodes).toEqual([24]);
    expect(p.quality.resolution).toBe(1080);
  });

  it("parses version suffixes", () => {
    const p = parseRelease("Anime.Show.S01E12v2.1080p.WEBRip-GRP");
    expect(p.version).toBe(2);
    expect(p.episodes).toEqual([12]);
  });

  it("parses dual audio", () => {
    expect(parseRelease("Anime.Movie.Dual.Audio.1080p.BluRay-SUBS").languages).toContain("dual-audio");
  });
});

describe("donor fixture floor (regression evidence)", () => {
  interface DonorCase {
    title: string;
    parsed: { quality: string; releaseGroup: string | null; languages: string[] };
  }
  const fixturePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../fixtures/donor/release-parser.json"
  );
  const donorCases = (JSON.parse(readFileSync(fixturePath, "utf8")) as { cases: DonorCase[] }).cases;

  // Titles where the donor's output was WRONG (fixtures/README defects) — the new parser must
  // NOT reproduce these values, so they are excluded from the agreement loop and asserted
  // correct in the dedicated tests above.
  const donorDefectTitles = new Set([
    "Blade.Runner.2049.2017.1080p.BluRay.DTS-HD.MA.5.1.x264-SPARKS", // year
    "2012.2009.1080p.BluRay.x264-METIS", // year
    "Rally.Movie.4x4.2015.1080p.BluRay-GRP", // fake episode
    "Series.Season.3.1080p.WEB-DL-GRP", // season blind spot
    "Series.Season 4.1080p.WEB-DL-GRP", // seasonless full-season
    "Daily.Show.2024.03.15.720p.HDTV.x264-TVGRP", // daily unsupported
    "One.Piece.1071.1080p.WEB.x264-ANiME", // absolute unsupported
    "[SubsPlease] Jujutsu Kaisen - 24 (1080p) [1A2B3C4D]", // bracket group unsupported
    "Space.Documentary.2021.4K.HDR-DOCS", // resolution alone is no longer source evidence
  ]);

  it("agrees with every donor quality classification where the donor was correct", () => {
    const disagreements: string[] = [];
    for (const c of donorCases) {
      if (donorDefectTitles.has(c.title)) continue;
      const mine = classifyQuality(parseRelease(c.title).quality);
      const donor = c.parsed.quality;
      if (donor === "Unknown" || mine === donor) continue;
      disagreements.push(`${c.title}: donor=${donor} mine=${mine}`);
    }
    expect(disagreements).toEqual([]);
  });

  it("agrees with donor release-group detection for trailing-dash groups", () => {
    const disagreements: string[] = [];
    for (const c of donorCases) {
      if (donorDefectTitles.has(c.title)) continue;
      if (c.parsed.releaseGroup == null) continue;
      const mine = parseRelease(c.title).releaseGroup;
      if (mine !== c.parsed.releaseGroup) {
        disagreements.push(`${c.title}: donor=${c.parsed.releaseGroup} mine=${mine}`);
      }
    }
    expect(disagreements).toEqual([]);
  });
});
