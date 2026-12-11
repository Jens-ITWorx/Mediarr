import { describe, expect, it } from "vitest";
import {
  delayScopeDomains,
  isScopedDelayProfile,
  parseDelayScopeColumn,
  resolveDelayProfile,
  type DelayScopeProfile,
} from "./delay-scope.js";

const p = (
  id: string,
  mediaDomains: string[] | null = null,
  tagIds: number[] | null = null
): DelayScopeProfile => ({ id, mediaDomains, tagIds });

const fallback = p("default");
const movieHdr = { domains: ["movie"], tagIds: [7] };

describe("delay profile scope resolver (ST040)", () => {
  it("uses the default when nothing is scoped, so existing installs are unchanged", () => {
    const result = resolveDelayProfile([fallback, p("other")], fallback, movieHdr);
    expect(result).toEqual({ profile: fallback, matchedBy: "default" });
  });

  it("orders tiers tag+domain > tag > domain > default regardless of list order", () => {
    const domain = p("domain", ["movie"]);
    const tag = p("tag", null, [7]);
    const both = p("both", ["movie"], [7]);
    for (const order of [
      [domain, tag, both],
      [both, tag, domain],
      [tag, both, domain],
    ])
      expect(resolveDelayProfile(order, fallback, movieHdr)).toMatchObject({
        profile: both,
        matchedBy: "tag+domain",
      });
    expect(resolveDelayProfile([domain, tag], fallback, movieHdr)).toMatchObject({
      profile: tag,
      matchedBy: "tag",
    });
    expect(resolveDelayProfile([domain], fallback, movieHdr)).toMatchObject({
      profile: domain,
      matchedBy: "domain",
    });
  });

  it("requires every listed dimension to match", () => {
    const seriesTag = p("series-tag", ["series"], [7]);
    const otherTag = p("other-tag", null, [8]);
    const books = p("books", ["book"]);
    expect(resolveDelayProfile([seriesTag, otherTag, books], fallback, movieHdr)).toEqual({
      profile: fallback,
      matchedBy: "default",
    });
    // an item without tags never matches a tag-scoped profile
    expect(
      resolveDelayProfile([p("tag", null, [7])], fallback, { domains: ["movie"], tagIds: [] })
        .matchedBy
    ).toBe("default");
  });

  it("breaks ties by most specific domain, then narrower scope, then list order", () => {
    const anime = { domains: delayScopeDomains("series", true), tagIds: [] };
    const series = p("series", ["series"]);
    const animeOnly = p("anime", ["anime"]);
    expect(resolveDelayProfile([series, animeOnly], fallback, anime).profile).toBe(animeOnly);
    expect(resolveDelayProfile([animeOnly, series], fallback, anime).profile).toBe(animeOnly);
    const wide = p("wide", ["movie", "series", "book"]);
    const narrow = p("narrow", ["movie"]);
    expect(resolveDelayProfile([wide, narrow], fallback, movieHdr).profile).toBe(narrow);
    const first = p("first", ["movie"]);
    const second = p("second", ["movie"]);
    expect(resolveDelayProfile([first, second], fallback, movieHdr).profile).toBe(first);
    expect(resolveDelayProfile([second, first], fallback, movieHdr).profile).toBe(second);
  });

  it("treats empty lists as unscoped and decodes stored columns defensively", () => {
    expect(isScopedDelayProfile(p("x", [], []))).toBe(false);
    expect(isScopedDelayProfile(p("x", ["movie"]))).toBe(true);
    expect(resolveDelayProfile([p("x", [], [])], fallback, movieHdr).matchedBy).toBe("default");
    expect(parseDelayScopeColumn(null, "domains")).toBeNull();
    expect(parseDelayScopeColumn('["movie","series"]', "domains")).toEqual(["movie", "series"]);
    expect(parseDelayScopeColumn("[3,1]", "tags")).toEqual([3, 1]);
    // unreadable values stay scoped to nothing instead of silently applying everywhere
    const broken = p(
      "broken",
      parseDelayScopeColumn("{oops", "domains"),
      parseDelayScopeColumn(null, "tags")
    );
    expect(isScopedDelayProfile(broken)).toBe(true);
    expect(resolveDelayProfile([broken], fallback, movieHdr).matchedBy).toBe("default");
    expect(delayScopeDomains("anime")).toEqual(["series", "anime"]);
    expect(delayScopeDomains("movie")).toEqual(["movie"]);
  });
});
