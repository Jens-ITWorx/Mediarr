import { describe, expect, it } from "vitest";
import {
  disabledDomainsOf,
  domainsSwitchedOffEverywhere,
  indexerServesDomain,
  withDomainSwitched,
} from "./indexer-domains.js";
import { indexerCoverage } from "./indexer-coverage.js";

describe("ST045 indexer switches per media domain", () => {
  it("treats a missing or malformed list as on everywhere", () => {
    expect(disabledDomainsOf({})).toEqual([]);
    expect(disabledDomainsOf({ disabledDomains: "movie" })).toEqual([]);
    expect(disabledDomainsOf({ disabledDomains: ["book", "nope", 3, "movie"] })).toEqual(["movie", "book"]);
    expect(indexerServesDomain({}, "movie")).toBe(true);
    expect(indexerServesDomain({ disabledDomains: ["movie"] }, "movie")).toBe(false);
    expect(indexerServesDomain({ disabledDomains: ["movie"] }, "series")).toBe(true);
  });

  it("flips one switch and keeps a canonical order", () => {
    expect(withDomainSwitched([], "book", false)).toEqual(["book"]);
    expect(withDomainSwitched(["book"], "movie", false)).toEqual(["movie", "book"]);
    expect(withDomainSwitched(["movie", "book"], "movie", true)).toEqual(["book"]);
    expect(withDomainSwitched(["book"], "book", false)).toEqual(["book"]);
  });

  it("reports a domain only when every enabled indexer is off for it", () => {
    expect(domainsSwitchedOffEverywhere([])).toEqual([]);
    expect(
      domainsSwitchedOffEverywhere([
        { enabled: true, disabledDomains: ["movie", "comic"] },
        { enabled: true, disabledDomains: ["movie"] },
        { enabled: false },
      ])
    ).toEqual(["movie"]);
    expect(domainsSwitchedOffEverywhere([{ enabled: false, disabledDomains: ["movie"] }])).toEqual([]);
  });

  it("coverage leaves out an indexer switched off for that domain", () => {
    const by = Object.fromEntries(
      indexerCoverage([
        { enabled: true, state: "healthy", categories: [], disabledDomains: ["movie"] },
        { enabled: true, state: "healthy", categories: [] },
      ]).map((entry) => [entry.domain, entry.healthy])
    );
    expect(by.movie).toBe(1);
    expect(by.series).toBe(2);
  });
});
