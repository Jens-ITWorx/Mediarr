import { describe, expect, it } from "vitest";
import { parseRelease } from "@mediarr/release-engine";
import { adultMovieMatcher, adultQuality, adultSceneMatcher, parseAdultRelease } from "./release.js";

const NOW = new Date("2026-10-28T00:00:00Z");
const target = { resourceRef: "adult-scene:x", domain: "other" as const, title: "x" };

describe("adult release parsing (TODO 258)", () => {
  it("reads studio, a two- or four-digit-year date, names, resolution and group", () => {
    expect(parseAdultRelease("CanaryStudio.24.01.15.Jane.Doe.Pool.Party.XXX.1080p.MP4-GRP", NOW)).toEqual({
      studioTokens: ["CanaryStudio"],
      date: "2024-01-15",
      nameTokens: ["Jane", "Doe", "Pool", "Party"],
      resolution: 1080,
      group: "GRP",
    });
    expect(parseAdultRelease("Canary Studio 2023.12.31 Jane Doe 2160p.mkv", NOW)).toMatchObject({
      studioTokens: ["Canary", "Studio"],
      date: "2023-12-31",
      nameTokens: ["Jane", "Doe"],
      resolution: 2160,
    });
    // a YY far in the future is a 19xx date
    expect(parseAdultRelease("Studio.98.05.04.Name.XXX", NOW).date).toBe("1998-05-04");
    // impossible month/day is not a date
    expect(parseAdultRelease("Studio.24.13.40.Name.XXX", NOW).date).toBeNull();
    expect(parseAdultRelease("Some.Movie.Title.XXX.720p.WEBRip-GRP", NOW)).toMatchObject({
      date: null,
      nameTokens: ["Some", "Movie", "Title"],
      resolution: 720,
    });
  });

  it("reads a bare resolution as WEB-DL so the quality ladder applies", () => {
    const title = "Studio.24.01.15.Name.XXX.1080p.MP4-GRP";
    expect(adultQuality(parseRelease(title), title)).toBe("WEBDL-1080p");
    const bluray = "Some.Movie.2019.XXX.1080p.BluRay.x264-GRP";
    expect(adultQuality(parseRelease(bluray), bluray)).toBe("Bluray-1080p");
    expect(adultQuality(parseRelease("Studio.24.01.15.Name.XXX"), "Studio.24.01.15.Name.XXX")).toBe("Unknown");
  });
});

describe("adult scene matcher", () => {
  const matcher = adultSceneMatcher({
    studioNames: ["Canary Studio", "Canary Network"],
    releaseDate: "2024-01-15",
    performerNames: ["Jane Doe"],
    title: "Pool Party",
    sameDayCompetitors: 0,
  });
  const check = (title: string) => matcher.matchIdentity(parseRelease(title), title, target);

  it("accepts a release of the studio (or its network) on the scene's date", () => {
    expect(check("CanaryStudio.24.01.15.Jane.Doe.Pool.Party.XXX.1080p.MP4-GRP").ok).toBe(true);
    expect(check("Canary.Network.2024.01.15.Jane.Doe.XXX.720p-GRP").ok).toBe(true);
  });

  it("never accepts a studio and date match without a performer or title of the scene", () => {
    expect(check("CanaryStudio.24.01.15.Someone.Else.XXX.1080p-GRP").reason).toMatch(/no performer or title/);
    const undated = adultSceneMatcher({
      studioNames: ["Canary Studio"],
      releaseDate: null,
      performerNames: ["Jane Doe"],
      title: "Pool Party",
      sameDayCompetitors: 0,
    });
    const title = "CanaryStudio.24.01.15.Jane.Doe.Pool.Party.XXX.1080p-GRP";
    expect(undated.matchIdentity(parseRelease(title), title, target).reason).toMatch(/no release date/);
  });

  it("rejects another studio, another date or a dateless release", () => {
    expect(check("OtherStudio.24.01.15.Jane.Doe.XXX.1080p-GRP")).toMatchObject({ ok: false, reason: "studio does not match" });
    expect(check("CanaryStudio.24.01.16.Jane.Doe.XXX.1080p-GRP").reason).toMatch(/is not 2024-01-15/);
    expect(check("CanaryStudio.Jane.Doe.Pool.Party.XXX.1080p-GRP").reason).toMatch(/no date/);
  });

  it("requires the names to decide when the studio has another wanted scene that day", () => {
    const tied = adultSceneMatcher({
      studioNames: ["Canary Studio"],
      releaseDate: "2024-01-15",
      performerNames: ["Jane Doe"],
      title: "Pool Party",
      sameDayCompetitors: 1,
    });
    const run = (title: string) => tied.matchIdentity(parseRelease(title), title, target);
    expect(run("CanaryStudio.24.01.15.Jane.Doe.XXX.1080p-GRP").ok).toBe(true);
    expect(run("CanaryStudio.24.01.15.Someone.Else.XXX.1080p-GRP").ok).toBe(false);
  });
});

describe("adult movie matcher", () => {
  const matcher = adultMovieMatcher({ title: "Canary Feature", year: 2019, studioNames: [] });
  const check = (title: string) => matcher.matchIdentity(parseRelease(title), title, target);
  it("matches the title tokens and a year within one", () => {
    expect(check("Canary.Feature.2019.XXX.1080p.WEBRip-GRP").ok).toBe(true);
    expect(check("Canary.Feature.2020.XXX.1080p-GRP").ok).toBe(true);
    expect(check("Canary.Feature.2015.XXX.1080p-GRP").ok).toBe(false);
    expect(check("Other.Feature.2019.XXX.1080p-GRP").ok).toBe(false);
  });
});
