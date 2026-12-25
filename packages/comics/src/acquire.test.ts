import { describe, expect, it } from "vitest";
import type { DecisionTarget, ParsedRelease } from "@mediarr/release-engine";
import { DecisionEngine,type DecisionPolicy } from "@mediarr/release-engine";
import type { Db } from "@mediarr/database";
import {
  comicIssueMatcher,
  comicPackMatcher,
  evaluatePackCoverage,
  parseComicRelease,
  seriesMatches,
} from "./acquire.js";

type ReleaseGroup = Parameters<DecisionEngine["evaluate"]>[0][number];

const target: DecisionTarget = { resourceRef: "comic-issue:x", domain: "comic", title: "Saga" };
const dummyParsed = {} as ParsedRelease;
it("ST023 applies the native CBZ profile to issue and pack decisions without video quality aliases",()=>{
 const policy:DecisionPolicy={profileId:"native-comics",allowedQualities:[],cutoff:"WEBDL-1080p",upgradesAllowed:true,minFormatScore:0,cutoffFormatScore:null,formatScores:{},sizeLimits:{},minimumSeeders:0,delay:{preferredProtocol:"either",torrentDelayMinutes:0,usenetDelayMinutes:0,bypassAboveFormatScore:null},formats:[],comicPolicy:{version:1,allowedFormats:["cbz"]}};
 const engine=new DecisionEngine({} as Db),group=(title:string):ReleaseGroup=>({key:title,title,sizeBytes:100,bestSeeders:10,infohash:null,sources:[{indexerId:"fixture",indexerName:"Fixture",title,sizeBytes:100,publishDate:null,seeders:10,leechers:0,categories:[],flags:[],protocol:"torrent",downloadUrl:null,magnetUrl:null,infohash:null,guid:title}]});
 const matcher=comicIssueMatcher({series:"Saga",issueIdentifier:"7"});
 expect(engine.evaluate([group("Saga 7 CBZ")],target,policy,matcher)[0]!.accepted).toBe(true);
 expect(engine.evaluate([group("Saga 7 CBR")],target,policy,matcher)[0]!.accepted).toBe(false);
 expect(engine.evaluate([group("Saga 7 (Digital)")],target,policy,matcher)[0]!.rejections.join(" ")).toMatch(/format claim is unknown/);
 expect(engine.evaluate([group("Saga 1-7 CBR")],target,policy,comicPackMatcher({series:"Saga",wantedIssues:["7"]}))[0]!.accepted).toBe(false);
 const legacy={...policy};delete legacy.comicPolicy;expect(engine.evaluate([group("Saga 7 CBR")],target,legacy,matcher)[0]!.accepted).toBe(true);
});

describe("parseComicRelease", () => {
  it.each([
    ["Saga Omnibus 01 (2012)", "omnibus"],
    ["Saga Vol. 2 (HC)", "hardcover"],
    ["Saga Hardcover (2012)", "hardcover"],
    ["Saga (Omnibus) (2012)", "omnibus"],
  ])("keeps the collection type without inventing issue coverage for %s", (title, editionType) => {
    const parsed = parseComicRelease(title);
    expect(parsed).toMatchObject({ series: "Saga", isPack: true, editionType, packIssues: [] });
    expect(evaluatePackCoverage(parsed, ["1"]).automationEligible).toBe(false);
  });

  it("recognises a labelled manga volume range while preserving non-Latin series names", () => {
    const title = "進撃の巨人 Vol. 03 #001-#006 (Hardcover)";
    const parsed = parseComicRelease(title);
    expect(parsed).toMatchObject({
      series: "進撃の巨人", isPack: true, editionType: "hardcover",
      packIssues: ["1", "2", "3", "4", "5", "6"],
    });
    expect(comicPackMatcher({ series: "進撃の巨人", wantedIssues: ["1", "6"] })
      .matchIdentity(dummyParsed, title, target).ok).toBe(true);
    expect(seriesMatches("進撃の巨人", "鋼の錬金術師")).toBe(false);
    expect(seriesMatches("英雄 2", "物語 2")).toBe(false);
  });

  it("does not mistake the year interval or a fractional issue for a pack of issues", () => {
    for (const title of ["Saga 2012-2016", "Saga #1.5-6", "Saga #1-6.5", "Saga 00001-6"]) {
      expect(parseComicRelease(title).packIssues).toEqual([]);
    }
  });
  it.each([
    ["100 Bullets 045 (2003)", "100 Bullets", "45", 2003],
    ["X-23 005 (2018)", "X-23", "5", 2018],
    ["52 017", "52", "17", null],
    ["Marvel 1602 03", "Marvel 1602", "3", null],
    ["2000 AD 2345", "2000 AD", "2345", null],
    ["2000 AD 1350 (2000)", "2000 AD", "1350", 2000],
    ["2000 AD 1350 2000", "2000 AD", "1350", 2000],
    ["Batman #-1 (2011)", "Batman", "-1", 2011],
  ])("keeps series numbers separate from the issue in %s", (title, series, issue, year) => {
    expect(parseComicRelease(title as string)).toMatchObject({
      series, issueIdentifier: issue, year, isPack: false,
    });
    expect(comicIssueMatcher({ series: series as string, issueIdentifier: issue as string })
      .matchIdentity(dummyParsed, title as string, target).ok).toBe(true);
  });

  it("parses a single issue with year and group tags", () => {
    const p = parseComicRelease("Saga 012 (2020) (Digital) (Zone-Empire)");
    expect(p.series).toBe("Saga");
    expect(p.issueIdentifier).toBe("12"); // zero-padding stripped, not coerced away
    expect(p.year).toBe(2020);
    expect(p.isPack).toBe(false);
  });

  it("keeps decimal and #-prefixed issue identifiers", () => {
    expect(parseComicRelease("The Sandman #1.5 (1989)").issueIdentifier).toBe("1.5");
    expect(parseComicRelease("Batman #7 (2011)").issueIdentifier).toBe("7");
  });

  it("does not invent an issue from the first number of a series-only title", () => {
    expect(parseComicRelease("2000 AD (2000)")).toMatchObject({ series: "2000 AD", issueIdentifier: null });
  });

  it("parses an issue range as a pack", () => {
    const p = parseComicRelease("Invincible 001-006 (2003)");
    expect(p.isPack).toBe(true);
    expect(p.packIssues).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("classifies TPB/collected editions as packs with unknown contents", () => {
    const p = parseComicRelease("Saga Vol. 01 (2012) (TPB) (Digital)");
    expect(p.isPack).toBe(true);
    expect(p.packIssues).toEqual([]);
    expect(p.editionType).toBe("tpb");
  });

  it("parses annuals without coercing the identifier", () => {
    const p = parseComicRelease("Batman Annual 1 (2012)");
    expect(p.editionType).toBe("annual");
    expect(p.issueIdentifier).toBe("Annual 1");
  });
});

describe("seriesMatches", () => {
  it("is normalized and prefix-tolerant", () => {
    expect(seriesMatches("The Sandman", "The Sandman")).toBe(true);
    expect(seriesMatches("Saga", "SAGA")).toBe(true);
    expect(seriesMatches("Batman", "Superman")).toBe(false);
  });
});

describe("comicIssueMatcher", () => {
  const matcher = comicIssueMatcher({ series: "Saga", issueIdentifier: "12" });
  it.each([
    ["Saga #2 of 6 (2024) (Digital).cbz", "Saga"],
    ["100.Bullets.002.OF.006.CBZ", "100 Bullets"],
    ["Saga 002 (of 006) (2024)", "Saga"],
  ])("matches the monitored issue, never the limited series count in %s", (title, series) => {
    const matches = (issueIdentifier: string) =>
      comicIssueMatcher({ series, issueIdentifier }).matchIdentity(dummyParsed, title, target).ok;
    expect(matches("6")).toBe(false);
    expect(matches("2")).toBe(true);
    expect(parseComicRelease(title)).toMatchObject({ series, issueIdentifier: "2", isPack: false });
  });
  it("accepts the exact issue and rejects the wrong one", () => {
    expect(matcher.matchIdentity(dummyParsed, "Saga 012 (2020)", target).ok).toBe(true);
    expect(matcher.matchIdentity(dummyParsed, "Saga 013 (2020)", target).ok).toBe(false);
    expect(matcher.matchIdentity(dummyParsed, "Paper Girls 012 (2020)", target).ok).toBe(false);
  });
  it("accepts a pack that covers the wanted issue (matchedVia pack)", () => {
    const r = matcher.matchIdentity(dummyParsed, "Saga 010-015 (2020)", target);
    expect(r.ok).toBe(true);
    expect(r.evidence?.matchedVia).toBe("pack");
  });
  it("matches non-numeric identifiers without coercion", () => {
    const m = comicIssueMatcher({ series: "The Sandman", issueIdentifier: "1.5" });
    expect(m.matchIdentity(dummyParsed, "The Sandman #1.5 (1989)", target).ok).toBe(true);
    expect(m.matchIdentity(dummyParsed, "The Sandman #1 (1989)", target).ok).toBe(false);
  });
});

describe("pack coverage + comicPackMatcher", () => {
  it("computes coverage and marks a complete pack automation-eligible", () => {
    const parsed = parseComicRelease("Invincible 001-004 (2003)");
    const cov = evaluatePackCoverage(parsed, ["1", "2", "3", "4"]);
    expect(cov.wantedCoverage).toBe("4/4");
    expect(cov.automationEligible).toBe(true);
  });

  it("rejects an incomplete pack for automation but explains coverage", () => {
    const parsed = parseComicRelease("Invincible 001-003 (2003)");
    const cov = evaluatePackCoverage(parsed, ["1", "2", "3", "4"]);
    expect(cov.wantedCoverage).toBe("3/4");
    expect(cov.missing).toEqual(["4"]);
    expect(cov.automationEligible).toBe(false);
    expect(cov.reason).toMatch(/incomplete required volume/);
  });

  it("comicPackMatcher surfaces coverage evidence and rejects incompleteness", () => {
    const matcher = comicPackMatcher({ series: "Invincible", wantedIssues: ["1", "2", "3", "4"] });
    const r = matcher.matchIdentity(dummyParsed, "Invincible 001-003 (2003)", target);
    expect(r.ok).toBe(false);
    expect((r.evidence?.coverage as { wantedCoverage: string }).wantedCoverage).toBe("3/4");
    const ok = matcher.matchIdentity(dummyParsed, "Invincible 001-004 (2003)", target);
    expect(ok.ok).toBe(true);
  });

  it("a collected TPB with unknown contents needs review (not auto-eligible)", () => {
    const matcher = comicPackMatcher({ series: "Saga", wantedIssues: ["1", "2", "3"] });
    const r = matcher.matchIdentity(dummyParsed, "Saga Vol 01 (2012) TPB", target);
    expect(r.ok).toBe(false);
    expect((r.evidence?.coverage as { reason: string }).reason).toMatch(/not enumerable/);
  });
});
