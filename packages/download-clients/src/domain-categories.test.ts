import { describe, expect, it } from "vitest";
import {
  domainCategoryDomain,
  domainCategoryProblem,
  effectiveCategory,
  parseDomainCategories,
} from "./categories.js";

describe("ST055 category per domain", () => {
  it("groups acquisition domains and leaves adult out", () => {
    expect(domainCategoryDomain("book-edition")).toBe("book");
    expect(domainCategoryDomain("comic-issue")).toBe("comic");
    expect(domainCategoryDomain("adult")).toBeNull();
  });

  it("chooses explicit Music labels while preserving both older fallbacks", () => {
    const domainCategories = parseDomainCategories({ movie: "movies", series: "tv-shows", music: "music" });
    expect(effectiveCategory({ acquisitionDomain: "movie", domainCategories, clientCategory: "global" })).toEqual({ category: "movies", source: "domain" });
    expect(effectiveCategory({ acquisitionDomain: "series", domainCategories, clientCategory: "global" })).toEqual({ category: "tv-shows", source: "domain" });
    expect(effectiveCategory({ acquisitionDomain: "music", domainCategories, clientCategory: "global" })).toEqual({ category: "music", source: "domain" });
    expect(effectiveCategory({ acquisitionDomain: "music", domainCategories: {}, clientCategory: "global" })).toEqual({ category: "global", source: "client" });
    expect(effectiveCategory({ acquisitionDomain: "music", representation: "flac", domainCategories: {}, clientCategory: null })).toEqual({ category: "mediarr-music-flac", source: "default" });
  });

  it("refuses unsafe or reserved categories", () => {
    expect(domainCategoryProblem("movies-hd")).toBeNull();
    expect(domainCategoryProblem("mediarr-{domain}-{representation}")).toBeNull();
    expect(domainCategoryProblem("Mediarr-Adult-x")).toBe("reserved");
    expect(domainCategoryProblem("a/b")).toBe("invalid");
    expect(domainCategoryProblem(" padded")).toBe("invalid");
    expect(domainCategoryProblem("")).toBe("invalid");
  });

  it("reads stored maps defensively", () => {
    expect(parseDomainCategories({ movie: "films", adult: "x", series: "mediarr-adult" })).toEqual({ movie: "films" });
    expect(parseDomainCategories("nope")).toEqual({});
  });

  it("prefers the domain category, then the client category, then the default", () => {
    expect(
      effectiveCategory({ acquisitionDomain: "movie", representation: "2160p", domainCategories: { movie: "films-{representation}" }, clientCategory: "all" })
    ).toEqual({ category: "films-2160p", source: "domain" });
    expect(effectiveCategory({ acquisitionDomain: "movie", domainCategories: {}, clientCategory: "all" })).toEqual({ category: "all", source: "client" });
    expect(effectiveCategory({ acquisitionDomain: "series", domainCategories: {}, clientCategory: null })).toEqual({ category: "mediarr-tv", source: "default" });
    expect(effectiveCategory({ acquisitionDomain: "adult", domainCategories: { movie: "films" }, clientCategory: null })).toEqual({ category: "mediarr-adult", source: "default" });
  });
});
